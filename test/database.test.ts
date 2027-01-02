import type {Server} from "node:http";
import type {AddressInfo} from "node:net";
import {isDeepStrictEqual} from "node:util";
import express, {type NextFunction, type Request, type Response} from "express";
import bearerToken from "express-bearer-token";
import jwt from "jsonwebtoken";
import {afterAll, beforeAll, beforeEach, expect, test, vi} from "vitest";
import {databaseRouter, initDB} from "../src/database";

type SnippetDocument = {username: unknown; name: string; snippet: object};

const collection = vi.hoisted(() => ({
    collectionName: "test",
    indexExists: async () => true,
    documents: [] as SnippetDocument[],
    matching: (filter: Partial<SnippetDocument>) => collection.documents.filter(d => isDeepStrictEqual({...d, ...filter}, d)),
    updateMany: async (filter: Omit<SnippetDocument, "snippet">, {$set}: {$set: Pick<SnippetDocument, "snippet">}) => {
        const matches = collection.matching(filter);
        matches.forEach(d => {
            Object.assign(d, $set);
        });
        if (!matches.length) {
            collection.documents.push({...filter, ...$set});
        }
        return {acknowledged: true};
    },
    deleteMany: async (filter: Partial<SnippetDocument>) => {
        const matches = collection.matching(filter);
        collection.documents = collection.documents.filter(d => !matches.includes(d));
        return {acknowledged: true, deletedCount: matches.length};
    },
    find: () => ({toArray: async () => collection.documents}),
    findOne: async (filter: Partial<SnippetDocument>) => collection.matching(filter)[0] ?? null
}));

vi.mock("../src/config", () => ({
    ServerConfig: {
        authProviders: {external: {issuers: ["test"]}},
        database: {uri: "mongodb://test", databaseName: "test"}
    },
    RuntimeConfig: {}
}));

vi.mock("../src/auth/external", () => ({
    generateExternalVerifiers: (verifiers: Map<string, unknown>) => verifiers.set("test", (token: string) => jwt.decode(token)),
    watchUserTable: vi.fn()
}));

vi.mock("mongodb", () => ({
    ObjectId: vi.fn(),
    MongoClient: {
        connect: async () => ({
            options: {},
            db: () => ({
                listCollections: () => ({hasNext: async () => true}),
                collection: () => collection,
                command: async () => ({})
            })
        })
    }
}));

let server: Server;

beforeAll(async () => {
    await initDB();
    const app = express();
    app.use(bearerToken(), express.json(), databaseRouter);
    app.use((err: {statusCode: number; message: string}, _req: Request, res: Response, _next: NextFunction) => {
        res.status(err.statusCode).json({success: false, message: err.message});
    });
    server = app.listen(0);
});

afterAll(() => {
    server.close();
});

beforeEach(() => {
    collection.documents = [];
});

function send(method: string, path: string, username: unknown, body?: object) {
    const token = jwt.sign({iss: "test", username}, "secret");
    return fetch(`http://localhost:${(server.address() as AddressInfo).port}/${path}`, {
        method,
        headers: {Authorization: `Bearer ${token}`, "Content-Type": "application/json"},
        body: JSON.stringify(body)
    });
}

const sendSnippet = (method: string, username: string, body: object) => send(method, "snippet", username, body);

async function getSnippets(username: unknown) {
    return (await (await send("GET", "snippets", username)).json()).snippets;
}

const update = {snippetName: "a", snippet: {snippetVersion: 1, frontendVersion: "v5", code: ""}};

test("A user with the name that owns the site snippets cannot write snippets", async () => {
    expect((await sendSnippet("PUT", "alice", update)).status).toBe(200);
    expect((await sendSnippet("PUT", "__global__", update)).status).toBe(403);
    expect(collection.documents.map(d => d.username)).toEqual(["alice"]);
});

test("Deleting fails for a site snippet, but not for a snippet that is already gone", async () => {
    collection.documents = [{username: "__global__", name: "site", snippet: update.snippet}];
    expect((await sendSnippet("DELETE", "alice", {snippetName: "site"})).status).toBe(404);
    expect((await sendSnippet("DELETE", "alice", {snippetName: "gone"})).status).toBe(200);
});

test("Saving a changed snippet replaces it, along with any copies that earlier versions stored", async () => {
    const save = (code: string) => sendSnippet("PUT", "alice", {...update, snippet: {...update.snippet, code}});
    for (const code of ["v1", "v2", "v1"]) {
        expect((await save(code)).status).toBe(200);
        expect(await getSnippets("alice")).toEqual({a: {...update.snippet, code}});
    }
    expect(collection.documents).toHaveLength(1);

    collection.documents.push({username: "alice", name: "a", snippet: {...update.snippet, code: "copy"}});
    await save("v3");
    expect(await getSnippets("alice")).toEqual({a: {...update.snippet, code: "v3"}});
});

test("Deleting a user's own version of a site snippet once brings back the site's", async () => {
    collection.documents = [
        {username: "__global__", name: "a", snippet: update.snippet},
        {username: "alice", name: "a", snippet: {...update.snippet, code: "v1"}},
        {username: "alice", name: "a", snippet: {...update.snippet, code: "v2"}}
    ];
    expect((await sendSnippet("DELETE", "alice", {snippetName: "a"})).status).toBe(200);
    expect(await getSnippets("alice")).toEqual({a: {...update.snippet, siteScoped: true}});
});

test("The list marks only the site snippets as such, and a user's own snippet replaces one", async () => {
    const own = {...update.snippet, code: "own"};
    collection.documents = [
        {username: "alice", name: "both", snippet: {...own, siteScoped: true}},
        {username: "__global__", name: "both", snippet: update.snippet},
        {username: "__global__", name: "site", snippet: update.snippet}
    ];
    expect(await getSnippets("alice")).toEqual({both: own, site: {...update.snippet, siteScoped: true}});
});

test("A user's invalid snippet does not hide the site's snippet of the same name", async () => {
    collection.documents = [
        {username: "alice", name: "both", snippet: {snippetVersion: 1, code: "old"}},
        {username: "__global__", name: "both", snippet: update.snippet}
    ];
    expect(await getSnippets("alice")).toEqual({both: {...update.snippet, siteScoped: true}});
});

test("The last code of an administrator is not given to other users", async () => {
    collection.documents = [{username: "__global__", name: "_previous", snippet: update.snippet}];
    expect(await getSnippets("alice")).toEqual({});
    collection.documents.push({username: "alice", name: "_previous", snippet: update.snippet});
    expect(await getSnippets("alice")).toEqual({_previous: update.snippet});
});

test("A user whose name is a list gets only their own snippets", async () => {
    collection.documents = [
        {username: ["alice"], name: "own", snippet: update.snippet},
        {username: ["__global__"], name: "other", snippet: update.snippet}
    ];
    expect(await getSnippets(["alice"])).toEqual({own: update.snippet});
});
