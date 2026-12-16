import Ajv from "ajv";
import addFormats from "ajv-formats";
import * as bodyParser from "body-parser";
import express, {type NextFunction, type Response} from "express";
import {BSON, type Collection, type Db, type Document, MongoClient, ObjectId} from "mongodb";
import {authGuard} from "./auth";
import {ServerConfig} from "./config";
import type {AuthenticatedRequest} from "./types";
import {logger, noCache} from "./util";

const PREFERENCE_SCHEMA_VERSION = 2;
const LAYOUT_SCHEMA_VERSION = 2;
const SNIPPET_SCHEMA_VERSION = 1;
const WORKSPACE_SCHEMA_VERSION = 2;
const preferenceSchema = require("../schemas/preferences_schema_2.json");
const layoutSchema = require("../schemas/layout_schema_2.json");
const snippetSchema = require("../schemas/snippet_schema_1.json");
const workspaceSchema = require("../schemas/workspace_schema_2.json");
const ajv = new Ajv({useDefaults: false, strictTypes: false});
const ajvWithDefaults = new Ajv({useDefaults: true, strictTypes: false});
addFormats(ajv);
addFormats(ajvWithDefaults);
const validatePreferences = ajv.compile(preferenceSchema);
const validateLayout = ajvWithDefaults.compile(layoutSchema);
const validateSnippet = ajvWithDefaults.compile(snippetSchema);
const validateWorkspace = ajvWithDefaults.compile(workspaceSchema);

// The size limit of a MongoDB document, in bytes
const MAX_DOCUMENT_SIZE = 16 * 1024 * 1024;

let client: MongoClient;
let preferenceCollection: Collection;
let layoutsCollection: Collection;
let snippetsCollection: Collection;
let workspacesCollection: Collection;

async function updateUsernameIndex(collection: Collection, unique: boolean) {
    const hasIndex = await collection.indexExists("username");
    if (!hasIndex) {
        await collection.createIndex({username: 1}, {name: "username", unique});
        logger.info(`Created username index for collection ${collection.collectionName}`);
    }
}

// Returns the size of a document that a save stores, in bytes. It includes the _id that MongoDB adds.
// BSON stores each item of an array with its index, so the document can be much larger than the JSON request.
function documentSize(document: Document) {
    return BSON.calculateObjectSize({_id: new ObjectId(), ...document});
}

// Returns the error for a save that MongoDB refused. MongoDB refuses a document larger than 16 MiB with code
// 10334. A save can make one even when it passes the size check, because it adds to the stored document.
function saveError(err: unknown, tooLargeMessage: string, otherMessage: string) {
    if ((err as {code?: number} | undefined)?.code === 10334) {
        return {statusCode: 413, message: tooLargeMessage};
    }
    return {statusCode: 500, message: otherMessage};
}

// Removes the documents whose user or name is not a non-empty string, and the documents that repeat a user and a
// name. Of the documents that repeat a user and a name, it keeps the one with the newest _id. It removes only the
// copies older than that one, so a newer copy that another controller adds meanwhile is kept. No user can read a
// document whose user or name is not a string, and such a value can make the unique index fail.
async function removeInvalidAndDuplicateNames(collection: Collection) {
    const isInvalid = (field: string) => [{$ne: [{$type: field}, "string"]}, {$eq: [field, ""]}];
    const invalidResult = await collection.deleteMany({$expr: {$or: [...isInvalid("$username"), ...isInvalid("$name")]}});
    if (invalidResult.deletedCount) {
        logger.warning(`Removed ${invalidResult.deletedCount} documents without a valid user or name from collection ${collection.collectionName}`);
    }
    const duplicates = await collection.aggregate([{$group: {_id: {username: "$username", name: "$name"}, newestId: {$max: "$_id"}, count: {$sum: 1}}}, {$match: {count: {$gt: 1}}}], {allowDiskUse: true}).toArray();
    for (const duplicate of duplicates) {
        const {username, name} = duplicate._id;
        const deleteResult = await collection.deleteMany({username, name, _id: {$lt: duplicate.newestId}});
        logger.info(`Removed ${deleteResult.deletedCount} older copies of '${name}' of user ${username} from collection ${collection.collectionName}`);
    }
}

// Adds a unique index on the user and the name, after removing the documents that would make it fail.
export async function updateNameIndex(collection: Collection) {
    if (await collection.indexExists("username_name")) {
        return;
    }
    // A controller of an earlier version that still runs can add a duplicate before the index exists. Then try again once.
    for (let attempt = 1; ; attempt++) {
        await removeInvalidAndDuplicateNames(collection);
        try {
            await collection.createIndex({username: 1, name: 1}, {name: "username_name", unique: true});
            break;
        } catch (err) {
            if (attempt > 1 || (err as {code?: number}).code !== 11000) {
                logger.error(`Could not create username_name index for collection ${collection.collectionName}: ${err}`);
                throw err;
            }
        }
    }
    logger.info(`Created username_name index for collection ${collection.collectionName}`);
}

// A name from a request must be a string. Another type, such as {"$ne": "x"}, would become a query operator.
function isValidName(name: unknown): name is string {
    return typeof name === "string" && name.length > 0;
}

// The backend stores an item in a file with its name, so it refuses a slash and a NUL. Refuse them here too, so that an item
// saved here can move to a backend. Items already stored under such a name can still be read and deleted.
function isValidNewName(name: unknown): name is string {
    return isValidName(name) && !/[/\0]/.test(name);
}

// Writes a size in bytes as the frontend does, where 1 KB is 1024 bytes and 1 MB is 1024 KB
function formatSize(bytes: number) {
    if (bytes < 1024) {
        return `${bytes} bytes`;
    }
    const kilobytes = (bytes / 1024).toFixed(1);
    return Number(kilobytes) < 1024 ? `${kilobytes} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// Returns the total size of the stored documents of a user that match the filter, in bytes.
async function storedSize(collection: Collection, filter: Document) {
    const [result] = await collection.aggregate([{$match: filter}, {$group: {_id: null, size: {$sum: {$bsonSize: "$$ROOT"}}}}]).toArray();
    return (result?.size as number | undefined) ?? 0;
}

/**
 * Returns why the user cannot save the item under its name, or undefined if the user can.
 *
 * A new name is refused when the user already stores the most items of its kind. A save is refused when it
 * makes the total size of the workspaces, layouts and snippets of the user larger than the limit. A save that
 * does not add to the total is accepted. So a user who is over a limit can still delete or replace items.
 *
 * The check and the save are separate steps, so saves sent at the same time can together go over a limit.
 *
 * @param document - the document that the save stores. Its item is in the field named by `kind`.
 */
async function checkUserLimits(collection: Collection, kind: "workspace" | "layout" | "snippet", maxCount: number | undefined, document: {username: string; name: string; [key: string]: unknown}) {
    const maxSize = ServerConfig.database.maxDatabaseSizePerUser;
    const filter = {username: document.username, name: document.name};

    if (maxCount !== undefined && !(await collection.countDocuments(filter, {limit: 1}))) {
        const count = await collection.countDocuments({username: document.username});
        if (count >= maxCount) {
            if (maxCount === 0) {
                return `You cannot store new ${kind}s.`;
            }
            return `You can store at most ${maxCount} ${maxCount === 1 ? kind : `${kind}s`}. Delete one, or save over an existing one.`;
        }
    }

    if (maxSize !== undefined) {
        let total = 0;
        for (const userCollection of [workspacesCollection, layoutsCollection, snippetsCollection]) {
            total += await storedSize(userCollection, {username: document.username});
        }
        // A save over a stored document replaces only its item, and keeps the other fields, such as `shared`
        const [stored] = await collection.aggregate([{$match: filter}, {$project: {itemSize: {$bsonSize: {item: `$${kind}`}}}}]).toArray();
        const added = stored ? BSON.calculateObjectSize({item: document[kind]}) - (stored.itemSize as number) : documentSize(document);
        if (total + added > maxSize && added > 0) {
            return `You can store at most ${formatSize(maxSize)} of workspaces, layouts and snippets. Delete some of them to save more.`;
        }
    }
    return undefined;
}

async function createOrGetCollection(db: Db, collectionName: string) {
    const collectionExists = await db.listCollections({name: collectionName}, {nameOnly: true}).hasNext();
    if (collectionExists) {
        return db.collection(collectionName);
    } else {
        logger.info(`Creating collection ${collectionName}`);
        return db.createCollection(collectionName);
    }
}

export async function initDB() {
    if (ServerConfig.database?.uri && ServerConfig.database?.databaseName) {
        try {
            client = await MongoClient.connect(ServerConfig.database.uri);
            const db = await client.db(ServerConfig.database.databaseName);
            layoutsCollection = await createOrGetCollection(db, "layouts");
            snippetsCollection = await createOrGetCollection(db, "snippets");
            preferenceCollection = await createOrGetCollection(db, "preferences");
            workspacesCollection = await createOrGetCollection(db, "workspaces");
            // Remove any existing validation in preferences collection
            await db.command({
                collMod: "preferences",
                validator: {},
                validationLevel: "off"
            });
            // Update collection indices if necessary
            await updateUsernameIndex(layoutsCollection, false);
            await updateUsernameIndex(snippetsCollection, false);
            await updateUsernameIndex(workspacesCollection, false);
            await updateUsernameIndex(preferenceCollection, true);
            await updateNameIndex(layoutsCollection);
            await updateNameIndex(snippetsCollection);

            logger.info(`Connected to ${client.options.dbName} on ${client.options.hosts} (Authenticated: ${client.options.credentials ? "Yes" : "No"})`);
        } catch (err) {
            logger.debug(err);
            logger.emerg("Error connecting to database");
            process.exit(1);
        }
    } else {
        logger.emerg("Database configuration not found");
        process.exit(1);
    }
}

export async function closeDB() {
    await client?.close();
}

async function handleGetPreferences(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    if (!req.username) {
        return next({statusCode: 403, message: "Invalid username"});
    }

    if (!preferenceCollection) {
        return next({statusCode: 501, message: "Database not configured"});
    }

    try {
        const doc = await preferenceCollection.findOne({username: req.username}, {projection: {_id: 0, username: 0}});
        if (doc) {
            const isValid = validatePreferences(doc);
            if (!isValid) {
                const errors = JSON.stringify(validatePreferences.errors);
                logger.warning(`Returning invalid preferences:\n${errors}`);
            }
            res.json({success: true, preferences: doc});
        } else {
            logger.debug(`No preferences found for user ${req.username}`);
            res.json({success: true, preferences: {}});
        }
    } catch (err) {
        logger.debug(err);
        return next({statusCode: 500, message: "Problem retrieving preferences"});
    }
}

async function handleSetPreferences(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    if (!req.username) {
        return next({statusCode: 403, message: "Invalid username"});
    }

    if (!preferenceCollection) {
        return next({statusCode: 501, message: "Database not configured"});
    }

    const update = req.body;
    // Check for malformed update
    if (!update || !Object.keys(update).length || update.username || update._id) {
        logger.warning("Malformed preference update received");
        return next({statusCode: 400, message: "Malformed preference update"});
    }

    update.version = PREFERENCE_SCHEMA_VERSION;

    const validUpdate = validatePreferences(update);
    if (!validUpdate) {
        const errors = JSON.stringify(validatePreferences.errors);
        logger.warning(`Rejecting invalid preference update:\n${errors}`);
        return next({statusCode: 400, message: "Invalid preference update"});
    }

    if (documentSize({username: req.username, ...(update as Document)}) > MAX_DOCUMENT_SIZE) {
        return next({statusCode: 413, message: "The preferences are too large to store"});
    }

    try {
        const updateResult = await preferenceCollection.updateOne({username: req.username}, {$set: update}, {upsert: true});
        if (updateResult.acknowledged) {
            logger.debug("Preferences updated");
            res.json({success: true});
        } else {
            logger.warning("Error updating preferences");
            return next({statusCode: 500, message: "Problem updating preferences"});
        }
    } catch (err) {
        logger.debug(err);
        return next(saveError(err, "The preferences are too large to store", "Error updating preferences"));
    }
}

async function handleClearPreferences(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    if (!req.username) {
        return next({statusCode: 403, message: "Invalid username"});
    }

    if (!preferenceCollection) {
        return next({statusCode: 501, message: "Database not configured"});
    }

    const keys: string[] = req.body?.keys;
    // Check for malformed update
    if (!keys || !Array.isArray(keys) || !keys.length) {
        logger.debug("Malformed key list received for clearing preferences");
        return next({statusCode: 400, message: "Malformed key list"});
    }

    const update: Record<string, string> = {};
    for (const key of keys) {
        update[key] = "";
    }

    try {
        const updateResult = await preferenceCollection.updateOne({username: req.username}, {$unset: update});
        if (updateResult.acknowledged) {
            logger.debug("Preferences cleared");
            res.json({success: true});
        } else {
            logger.debug("Error clearing preferences");
            return next({statusCode: 500, message: "Problem clearing preferences"});
        }
    } catch (err) {
        logger.debug("Error clearing preferences");
        logger.debug(err);
        return next({statusCode: 500, message: "Problem clearing preferences"});
    }
}

async function handleGetLayouts(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    if (!req.username) {
        return next({statusCode: 403, message: "Invalid username"});
    }

    if (!layoutsCollection) {
        return next({statusCode: 501, message: "Database not configured"});
    }

    try {
        const layoutList = await layoutsCollection.find({username: req.username}, {projection: {_id: 0, username: 0}}).toArray();
        const layouts: Record<string, string> = {};
        for (const entry of layoutList) {
            if (entry.name && entry.layout) {
                const isValid = validateLayout(entry.layout);
                if (!isValid) {
                    const errors = JSON.stringify(validateLayout.errors);
                    logger.warning(`Returning invalid layout '${entry.name}':\n${errors}`);
                }
                layouts[entry.name] = entry.layout;
            }
        }
        res.json({success: true, layouts});
    } catch (err) {
        logger.debug(err);
        return next({statusCode: 500, message: "Problem retrieving layouts"});
    }
}

async function handleSetLayout(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    if (!req.username) {
        return next({statusCode: 403, message: "Invalid username"});
    }

    if (!layoutsCollection) {
        return next({statusCode: 501, message: "Database not configured"});
    }

    const layoutName = req.body?.layoutName;
    const layout = req.body?.layout;
    // Check for malformed update
    if (!isValidNewName(layoutName) || !layout || layout.layoutVersion !== LAYOUT_SCHEMA_VERSION) {
        return next({statusCode: 400, message: "Malformed layout update"});
    }

    const validUpdate = validateLayout(layout);
    if (!validUpdate) {
        const errors = JSON.stringify(validateLayout.errors);
        logger.warning(`Rejecting invalid layout update:\n${errors}`);
        return next({statusCode: 400, message: "Invalid layout update"});
    }

    if (documentSize({username: req.username, name: layoutName, layout}) > MAX_DOCUMENT_SIZE) {
        return next({statusCode: 413, message: "The layout is too large to store"});
    }

    try {
        const limitMessage = await checkUserLimits(layoutsCollection, "layout", ServerConfig.database.maxLayoutsPerUser, {username: req.username, name: layoutName, layout});
        if (limitMessage) {
            return next({statusCode: 403, message: limitMessage});
        }
        const updateResult = await layoutsCollection.updateOne({username: req.username, name: layoutName}, {$set: {layout}}, {upsert: true});
        if (updateResult.acknowledged) {
            res.json({success: true});
        } else {
            return next({statusCode: 500, message: "Problem updating layout"});
        }
    } catch (err) {
        logger.debug(err);
        return next(saveError(err, "The layout is too large to store", "Error updating layout"));
    }
}

async function handleClearLayout(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    if (!req.username) {
        return next({statusCode: 403, message: "Invalid username"});
    }

    if (!layoutsCollection) {
        return next({statusCode: 501, message: "Database not configured"});
    }

    const layoutName = req.body?.layoutName;
    if (!isValidName(layoutName)) {
        return next({statusCode: 400, message: "Malformed layout name"});
    }

    try {
        const deleteResult = await layoutsCollection.deleteOne({
            username: req.username,
            name: layoutName
        });
        if (deleteResult.acknowledged) {
            res.json({success: true});
        } else {
            return next({statusCode: 500, message: "Problem clearing layout"});
        }
    } catch (err) {
        logger.error(err);
        return next({statusCode: 500, message: "Problem clearing layout"});
    }
}

async function handleGetSnippets(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    if (!req.username) {
        return next({statusCode: 403, message: "Invalid username"});
    }

    if (!snippetsCollection) {
        return next({statusCode: 501, message: "Database not configured"});
    }

    try {
        const snippetList = await snippetsCollection.find({username: req.username}, {projection: {_id: 0, username: 0}}).toArray();
        const snippets: Record<string, string> = {};
        for (const entry of snippetList) {
            if (entry.name && entry.snippet) {
                const isValid = validateSnippet(entry.snippet);
                if (!isValid) {
                    const errors = JSON.stringify(validateSnippet.errors);
                    logger.warning(`Returning invalid snippet '${entry.name}':\n${errors}`);
                }
                snippets[entry.name] = entry.snippet;
            }
        }
        res.json({success: true, snippets});
    } catch (err) {
        logger.debug(err);
        return next({statusCode: 500, message: "Problem retrieving snippets"});
    }
}

async function handleSetSnippet(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    if (!req.username) {
        return next({statusCode: 403, message: "Invalid username"});
    }

    if (!snippetsCollection) {
        return next({statusCode: 501, message: "Database not configured"});
    }

    const snippetName = req.body?.snippetName;
    const snippet = req.body?.snippet;
    // Check for malformed update
    if (!isValidNewName(snippetName) || !snippet || snippet.snippetVersion !== SNIPPET_SCHEMA_VERSION) {
        return next({statusCode: 400, message: "Malformed snippet update"});
    }

    const validUpdate = validateSnippet(snippet);
    if (!validUpdate) {
        const errors = JSON.stringify(validateSnippet.errors);
        logger.error(`Rejecting invalid snippet update:\n${errors}`);
        return next({statusCode: 400, message: "Invalid snippet update"});
    }

    if (documentSize({username: req.username, name: snippetName, snippet}) > MAX_DOCUMENT_SIZE) {
        return next({statusCode: 413, message: "The snippet is too large to store"});
    }

    try {
        const limitMessage = await checkUserLimits(snippetsCollection, "snippet", ServerConfig.database.maxSnippetsPerUser, {username: req.username, name: snippetName, snippet});
        if (limitMessage) {
            return next({statusCode: 403, message: limitMessage});
        }
        const updateResult = await snippetsCollection.updateOne({username: req.username, name: snippetName}, {$set: {snippet}}, {upsert: true});
        if (updateResult.acknowledged) {
            res.json({success: true});
        } else {
            return next({statusCode: 500, message: "Problem updating snippet"});
        }
    } catch (err) {
        logger.debug(err);
        return next(saveError(err, "The snippet is too large to store", "Error updating snippet"));
    }
}

async function handleClearSnippet(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    if (!req.username) {
        return next({statusCode: 403, message: "Invalid username"});
    }

    if (!snippetsCollection) {
        return next({statusCode: 501, message: "Database not configured"});
    }

    const snippetName = req.body?.snippetName;
    if (!isValidName(snippetName)) {
        return next({statusCode: 400, message: "Malformed snippet name"});
    }

    try {
        const deleteResult = await snippetsCollection.deleteOne({
            username: req.username,
            name: snippetName
        });
        if (deleteResult.acknowledged) {
            res.json({success: true});
        } else {
            return next({statusCode: 500, message: "Problem clearing snippet"});
        }
    } catch (err) {
        logger.error(err);
        return next({statusCode: 500, message: "Problem clearing snippet"});
    }
}

async function handleClearWorkspace(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    if (!req.username) {
        return next({statusCode: 403, message: "Invalid username"});
    }

    if (!workspacesCollection) {
        return next({statusCode: 501, message: "Database not configured"});
    }

    const workspaceName = req.body?.workspaceName;
    if (!isValidName(workspaceName)) {
        return next({statusCode: 400, message: "Malformed workspace name"});
    }
    // TODO: handle CRUD with workspace ID instead of name
    // const workspaceId = req.body?.id;

    try {
        const deleteResult = await workspacesCollection.deleteOne({
            username: req.username,
            name: workspaceName
        });
        if (deleteResult.acknowledged) {
            res.json({success: true});
        } else {
            return next({statusCode: 500, message: "Problem clearing workspace"});
        }
    } catch (err) {
        logger.error(err);
        return next({statusCode: 500, message: "Problem clearing workspace"});
    }
}

async function handleGetWorkspaceList(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    if (!req.username) {
        return next({statusCode: 403, message: "Invalid username"});
    }

    if (!workspacesCollection) {
        return next({statusCode: 501, message: "Database not configured"});
    }

    try {
        const workspaceList = await workspacesCollection.find({username: req.username}, {projection: {_id: 1, name: 1, "workspace.date": 1}}).toArray();
        const workspaces =
            workspaceList?.map(w => ({
                ...w,
                id: w._id.toString(),
                date: w.workspace?.date
            })) ?? [];
        res.json({success: true, workspaces});
    } catch (err) {
        logger.debug(err);
        return next({statusCode: 500, message: "Problem retrieving workspaces"});
    }
}

async function handleGetWorkspaceByName(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    if (!req.username) {
        return next({statusCode: 403, message: "Invalid username"});
    }

    if (!req.params?.name) {
        return next({statusCode: 403, message: "Invalid workspace name"});
    }

    if (!workspacesCollection) {
        return next({statusCode: 501, message: "Database not configured"});
    }

    try {
        const queryResult = await workspacesCollection.findOne({username: req.username, name: req.params.name}, {projection: {username: 0}});
        if (!queryResult?.workspace) {
            return next({statusCode: 404, message: "Workspace not found"});
        } else {
            const workspace = {
                id: queryResult._id.toString(),
                name: queryResult.name,
                editable: true,
                ...queryResult.workspace
            };
            const isValid = validateWorkspace(workspace);
            if (!isValid) {
                const errors = JSON.stringify(validateWorkspace.errors);
                logger.warning(`Returning invalid workspace '${workspace.name}':\n${errors}`);
            }
            res.json({success: true, workspace: workspace});
        }
    } catch (err) {
        logger.debug(err);
        return next({statusCode: 500, message: "Problem retrieving workspace"});
    }
}

async function handleGetWorkspaceByKey(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    if (!req.username) {
        return next({statusCode: 403, message: "Invalid username"});
    }

    if (!req.params?.key) {
        return next({statusCode: 403, message: "Invalid workspace id"});
    }

    if (!workspacesCollection) {
        return next({statusCode: 501, message: "Database not configured"});
    }

    try {
        const objectId = Buffer.from(req.params.key, "base64url").toString("hex");
        const queryResult = await workspacesCollection.findOne({
            _id: new ObjectId(objectId)
        });
        if (!queryResult?.workspace) {
            return next({statusCode: 404, message: "Workspace not found"});
        } else if (queryResult.username !== req.username && !queryResult.shared) {
            return next({statusCode: 403, message: "Workspace not accessible"});
        } else {
            const workspace = {
                id: queryResult._id.toString(),
                name: queryResult.name,
                editable: queryResult.username === req.username,
                ...queryResult.workspace
            };
            const isValid = validateWorkspace(workspace);
            if (!isValid) {
                const errors = JSON.stringify(validateWorkspace.errors);
                logger.warning(`Returning invalid workspace '${workspace.name}':\n${errors}`);
            }
            res.json({success: true, workspace: workspace});
        }
    } catch (err) {
        logger.debug(err);
        return next({statusCode: 500, message: "Problem retrieving workspace"});
    }
}

async function handleSetWorkspace(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    if (!req.username) {
        return next({statusCode: 403, message: "Invalid username"});
    }

    if (!workspacesCollection) {
        return next({statusCode: 501, message: "Database not configured"});
    }

    const workspaceName = req.body?.workspaceName;
    const workspace = req.body?.workspace;
    // Check for malformed update
    if (!isValidNewName(workspaceName) || !workspace || workspace.workspaceVersion !== WORKSPACE_SCHEMA_VERSION) {
        return next({statusCode: 400, message: "Malformed workspace update"});
    }

    const validUpdate = validateWorkspace(workspace);
    if (!validUpdate) {
        const errors = JSON.stringify(validateWorkspace.errors);
        logger.error(`Rejecting invalid workspace update:\n${errors}`);
        return next({statusCode: 400, message: "Invalid workspace update"});
    }

    if (documentSize({username: req.username, name: workspaceName, workspace}) > MAX_DOCUMENT_SIZE) {
        return next({statusCode: 413, message: "The workspace is too large to store"});
    }

    try {
        const limitMessage = await checkUserLimits(workspacesCollection, "workspace", ServerConfig.database.maxWorkspacesPerUser, {username: req.username, name: workspaceName, workspace});
        if (limitMessage) {
            return next({statusCode: 403, message: limitMessage});
        }
        const updateResult = await workspacesCollection.findOneAndUpdate({username: req.username, name: workspaceName}, {$set: {workspace}}, {upsert: true, returnDocument: "after"});
        if (updateResult.ok && updateResult.value) {
            res.json({
                success: true,
                workspace: {
                    ...(workspace as Record<string, unknown>),
                    id: updateResult.value._id.toString(),
                    editable: true,
                    name: workspaceName
                }
            });
            return;
        } else {
            return next({statusCode: 500, message: "Problem updating workspace"});
        }
    } catch (err) {
        logger.debug(err);
        return next(saveError(err, "The workspace is too large to store", "Error updating workspace"));
    }
}

async function handleShareWorkspace(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    if (!req.username) {
        return next({statusCode: 403, message: "Invalid username"});
    }

    const id = req.params.id as string;
    if (!id) {
        return next({statusCode: 403, message: "Invalid workspace id"});
    }

    if (!workspacesCollection) {
        return next({statusCode: 501, message: "Database not configured"});
    }

    try {
        const updateResult = await workspacesCollection.findOneAndUpdate(
            {
                _id: new ObjectId(id),
                username: req.username
            },
            {$set: {shared: true}}
        );
        if (updateResult.ok) {
            const shareKey = Buffer.from(id, "hex").toString("base64url");
            res.json({success: true, id, shareKey});
        } else {
            return next({statusCode: 500, message: "Problem sharing workspace"});
        }
    } catch (err) {
        logger.debug(err);
        return next({statusCode: 500, message: "Error updating workspace"});
    }
}

export const databaseRouter = express.Router();

// Check the user before reading the body. A saved workspace includes a thumbnail, so it is often larger
// than the default limit of 100 kB.
databaseRouter.use(authGuard, noCache, bodyParser.json({limit: ServerConfig.database.maxItemSize}));

databaseRouter.get("/preferences", handleGetPreferences);
databaseRouter.put("/preferences", handleSetPreferences);
databaseRouter.delete("/preferences", handleClearPreferences);

databaseRouter.get("/layouts", handleGetLayouts);
databaseRouter.put("/layout", handleSetLayout);
databaseRouter.delete("/layout", handleClearLayout);

databaseRouter.get("/snippets", handleGetSnippets);
databaseRouter.put("/snippet", handleSetSnippet);
databaseRouter.delete("/snippet", handleClearSnippet);

databaseRouter.post("/share/workspace/:id", handleShareWorkspace);

databaseRouter.get("/list/workspaces", handleGetWorkspaceList);
databaseRouter.get("/workspace/key/:key", handleGetWorkspaceByKey);
databaseRouter.get("/workspace/:name", handleGetWorkspaceByName);
databaseRouter.put("/workspace", handleSetWorkspace);
databaseRouter.delete("/workspace", handleClearWorkspace);
