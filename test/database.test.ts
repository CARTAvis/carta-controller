import type {AddressInfo} from "node:net";
import express, {type NextFunction, type Request, type Response} from "express";
import {type Collection, type Db, MongoClient} from "mongodb";
import {afterAll, beforeAll, beforeEach, describe, expect, test, vi} from "vitest";
import winston from "winston";

// These tests need a MongoDB server. They are skipped when CARTA_TEST_MONGODB_URI is not set.
const testConfig = vi.hoisted(() => ({
    uri: process.env.CARTA_TEST_MONGODB_URI ?? "",
    databaseName: `carta_controller_test_${process.pid}`,
    maxItemSize: 8 * 1024 * 1024
}));

vi.mock("../src/config", () => ({
    ServerConfig: {database: testConfig},
    RuntimeConfig: {}
}));

// The user of a request is the value of the x-test-user header. A request without it is refused.
vi.mock("../src/auth", () => ({
    authGuard: (req: Request & {username?: string}, _res: Response, next: NextFunction) => {
        req.username = req.header("x-test-user");
        next(req.username ? undefined : {statusCode: 403, message: "Not authorized"});
    }
}));

describe.skipIf(!testConfig.uri)("database routes", () => {
    let client: MongoClient;
    let db: Db;
    let baseUrl: string;
    let server: ReturnType<express.Express["listen"]>;
    let updateNameIndex: (collection: Collection) => Promise<void>;

    // An empty user sends the request without one
    const request = async (method: string, path: string, body?: unknown, user = "alice") => {
        const res = await fetch(`${baseUrl}/api/database${path}`, {
            method,
            headers: {"content-type": "application/json", ...(user ? {"x-test-user": user} : {})},
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        return {status: res.status, body: await res.json()};
    };

    beforeAll(async () => {
        const {logger} = await import("../src/util");
        logger.add(new winston.transports.Console({silent: true}));
        const {databaseRouter, initDB, updateNameIndex: update} = await import("../src/database");
        updateNameIndex = update;
        await initDB();

        const app = express();
        app.use("/api/database", databaseRouter);
        app.use((err: {statusCode?: number; message?: string}, _req: Request, res: Response, _next: NextFunction) => {
            res.status(err.statusCode ?? 500).json({status: "error", message: err.message});
        });
        server = app.listen(0);
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

        client = await MongoClient.connect(testConfig.uri);
        db = client.db(testConfig.databaseName);
    });

    afterAll(async () => {
        server?.close();
        await db?.dropDatabase();
        await client?.close();
        const {closeDB} = await import("../src/database");
        await closeDB();
    });

    beforeEach(async () => {
        for (const name of ["preferences", "layouts", "snippets", "workspaces"]) {
            await db.collection(name).deleteMany({});
        }
    });

    test("saves a workspace of version 2", async () => {
        const workspace = {workspaceVersion: 2, frontendVersion: "6.1.0", files: [{id: 0, source: {type: "file", directory: "data", filename: "a.fits"}}]};
        const saved = await request("PUT", "/workspace", {workspaceName: "w", workspace});
        expect(saved.status).toBe(200);

        const read = await request("GET", "/workspace/w");
        expect(read.status).toBe(200);
        expect(read.body.workspace).toMatchObject(workspace);
    });

    test.each([
        // Workspace version 1 is stored with workspaceVersion 0
        ["version 1", {workspaceVersion: 0, frontendVersion: "6.0.0", files: [{id: 0, filename: "a.fits"}]}],
        ["version 2 with the files of version 1", {workspaceVersion: 2, frontendVersion: "6.1.0", files: [{id: 0, filename: "a.fits"}]}]
    ])("refuses to save a workspace of %s", async (_description, workspace) => {
        const saved = await request("PUT", "/workspace", {workspaceName: "w", workspace});
        expect(saved.status).toBe(400);
    });

    test("returns a stored workspace of version 1 by name, so that the frontend can upgrade it", async () => {
        const workspace = {workspaceVersion: 0, frontendVersion: "6.0.0", files: [{id: 0, filename: "a.fits", directory: "data"}]};
        await db.collection("workspaces").insertOne({username: "alice", name: "old", workspace});

        const read = await request("GET", "/workspace/old");
        expect(read.status).toBe(200);
        expect(read.body.workspace).toMatchObject({name: "old", editable: true, ...workspace});
    });

    describe.each([
        ["workspace", "workspaceName", {workspaceVersion: 2, frontendVersion: "6.1.0", files: []}],
        ["layout", "layoutName", {layoutVersion: 2, docked: {type: "row", content: [{type: "component", id: "image-view"}]}, floating: []}],
        ["snippet", "snippetName", {snippetVersion: 1, frontendVersion: "6.1.0", code: ""}]
    ])("a %s name that the backend refuses", (type, nameField, item) => {
        test.each(["a/b", "../a", "a\0b"])("is refused: %j", async name => {
            const saved = await request("PUT", `/${type}`, {[nameField]: name, [type]: item});
            expect(saved.status).toBe(400);
            expect(await db.collection(`${type}s`).countDocuments()).toBe(0);
            // The same item is accepted under another name
            expect((await request("PUT", `/${type}`, {[nameField]: "a#b?c", [type]: item})).status).toBe(200);
        });

        test("can be deleted when it is already stored", async () => {
            await db.collection(`${type}s`).insertOne({username: "alice", name: "a/b", [type]: item});
            expect((await request("DELETE", `/${type}`, {[nameField]: "a/b"})).status).toBe(200);
            expect(await db.collection(`${type}s`).countDocuments()).toBe(0);
        });
    });

    test("accepts a request up to the size limit, and refuses a larger one with 413", async () => {
        const workspace = (thumbnailSize: number) => ({workspaceVersion: 2, frontendVersion: "6.1.0", files: [], thumbnail: "a".repeat(thumbnailSize)});
        // A thumbnail of 150 kB is larger than the default limit of body-parser
        const saved = await request("PUT", "/workspace", {workspaceName: "w", workspace: workspace(150_000)});
        expect(saved.status).toBe(200);

        const tooLarge = await request("PUT", "/workspace", {workspaceName: "w", workspace: workspace(testConfig.maxItemSize)});
        expect(tooLarge.status).toBe(413);
    });

    test("refuses a request without a user before reading its body", async () => {
        const workspace = {workspaceVersion: 2, frontendVersion: "6.1.0", files: [], thumbnail: "a".repeat(testConfig.maxItemSize)};
        expect((await request("PUT", "/workspace", {workspaceName: "w", workspace}, "")).status).toBe(403);
    });

    test("refuses with 413 a request under the size limit that makes a document larger than MongoDB accepts", async () => {
        // An empty string is 3 bytes in JSON, and about 13 bytes as an item of a BSON array
        const tags = new Array(1_400_000).fill("");
        const saved = await request("PUT", "/snippet", {snippetName: "s", snippet: {snippetVersion: 1, frontendVersion: "6.1.0", code: "", tags}});
        expect(saved.status).toBe(413);
        expect(await db.collection("snippets").countDocuments()).toBe(0);
    });

    test("refuses with 413 a preferences update that makes the stored preferences larger than MongoDB accepts", async () => {
        // Each update adds a key to the stored preferences, which become larger than 16 MiB at the third one
        for (const key of ["a", "b"]) {
            expect((await request("PUT", "/preferences", {[key]: "x".repeat(7_000_000)})).status).toBe(200);
        }
        expect((await request("PUT", "/preferences", {c: "x".repeat(7_000_000)})).status).toBe(413);
    });

    const layout = (widget: string) => ({layoutVersion: 2, docked: {type: "row", content: [{type: "component", id: widget}]}, floating: []});
    const snippet = (code: string) => ({snippetVersion: 1, frontendVersion: "6.1.0", code});

    test.each([
        ["layout", layout("image-view"), layout("render-config")],
        ["snippet", snippet("a"), snippet("b")]
    ])("replaces a %s saved under an existing name, and deletes it", async (kind, first, second) => {
        expect((await request("PUT", `/${kind}`, {[`${kind}Name`]: "x", [kind]: first})).status).toBe(200);
        expect((await request("PUT", `/${kind}`, {[`${kind}Name`]: "x", [kind]: second})).status).toBe(200);
        expect(await db.collection(`${kind}s`).countDocuments({username: "alice"})).toBe(1);
        expect((await request("GET", `/${kind}s`)).body[`${kind}s`]).toEqual({x: second});

        expect((await request("DELETE", `/${kind}`, {[`${kind}Name`]: "x"})).status).toBe(200);
        expect((await request("GET", `/${kind}s`)).body[`${kind}s`]).toEqual({});
    });

    test.each([
        ["PUT", "/layout", {layoutName: {$ne: "x"}, layout: layout("image-view")}],
        ["DELETE", "/layout", {layoutName: {$ne: "x"}}],
        ["DELETE", "/layout", {}],
        ["PUT", "/snippet", {snippetName: {$ne: "x"}, snippet: snippet("a")}],
        ["DELETE", "/snippet", {snippetName: {$ne: "x"}}],
        ["PUT", "/workspace", {workspaceName: {$ne: "x"}, workspace: {workspaceVersion: 2, frontendVersion: "6.1.0", files: []}}],
        ["DELETE", "/workspace", {workspaceName: {$ne: "x"}}]
    ])("refuses %s %s with a name that is not a string: %o", async (method, path, body) => {
        const stored = {
            layouts: {username: "alice", name: "y", layout: layout("image-view")},
            snippets: {username: "alice", name: "y", snippet: snippet("a")},
            workspaces: {username: "alice", name: "y", workspace: {workspaceVersion: 2, frontendVersion: "6.1.0", files: []}}
        };
        for (const [name, document] of Object.entries(stored)) {
            await db.collection(name).insertOne({...document});
        }

        expect((await request(method, path, body)).status).toBe(400);
        for (const [name, document] of Object.entries(stored)) {
            expect(
                await db
                    .collection(name)
                    .find({}, {projection: {_id: 0}})
                    .toArray()
            ).toEqual([document]);
        }
    });

    test("removes the stored copies of a name, keeping the newest, before adding the unique index", async () => {
        const collection = db.collection("old_layouts");
        await collection.insertMany([
            {username: "alice", name: "x", layout: "v1"},
            {username: "alice", name: "x", layout: "v2"},
            {username: "alice", name: "x", layout: "v3"},
            {username: "alice", name: "y", layout: "v1"},
            {username: "bob", name: "x", layout: "v1"}
        ]);

        await updateNameIndex(collection);

        const documents = await collection.find({}, {projection: {_id: 0}}).toArray();
        expect(documents).toEqual([
            {username: "alice", name: "x", layout: "v3"},
            {username: "alice", name: "y", layout: "v1"},
            {username: "bob", name: "x", layout: "v1"}
        ]);
        await expect(collection.insertOne({username: "alice", name: "x", layout: "v4"})).rejects.toThrow(/duplicate key/);
    });

    test("keeps a copy of a name that another controller adds while the stored copies are removed", async () => {
        const stored = db.collection("racing_layouts");
        await stored.insertMany([
            {username: "alice", name: "x", layout: "v1"},
            {username: "alice", name: "x", layout: "v2"}
        ]);
        // A controller of an earlier version adds a newer copy after the copies of each name are counted
        let added = false;
        const collection = new Proxy(stored, {
            get(target, property) {
                if (property === "aggregate") {
                    return (...args: Parameters<Collection["aggregate"]>) => {
                        const cursor = target.aggregate(...args);
                        return {
                            toArray: async () => {
                                const result = await cursor.toArray();
                                if (!added) {
                                    added = true;
                                    await target.insertOne({username: "alice", name: "x", layout: "v3"});
                                }
                                return result;
                            }
                        };
                    };
                }
                const value = Reflect.get(target, property);
                return typeof value === "function" ? value.bind(target) : value;
            }
        });

        await updateNameIndex(collection);

        expect(await stored.find({}, {projection: {_id: 0}}).toArray()).toEqual([{username: "alice", name: "x", layout: "v3"}]);
        expect(await stored.indexExists("username_name")).toBe(true);
    });

    test("removes the stored documents without a valid user or name before adding the unique index", async () => {
        const collection = db.collection("invalid_layouts");
        // An earlier version stored any name that is not empty, such as an array. Arrays that share an item break the unique index.
        await collection.insertMany([
            {username: "alice", name: ["x", "y"], layout: "v1"},
            {username: "alice", name: ["x", "z"], layout: "v1"},
            {username: "alice", name: "x", layout: "v1"},
            {username: "alice", layout: "v1"},
            {username: "alice", name: "", layout: "v1"},
            {username: "alice", name: {$ne: "x"}, layout: "v1"},
            // A missing user and a null user are both null in the index
            {name: "x", layout: "v1"},
            {username: null, name: "x", layout: "v1"}
        ]);

        await updateNameIndex(collection);

        expect(await collection.find({}, {projection: {_id: 0}}).toArray()).toEqual([{username: "alice", name: "x", layout: "v1"}]);
        expect(await collection.indexExists("username_name")).toBe(true);
    });
});
