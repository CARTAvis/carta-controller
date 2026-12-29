import type {Server} from "node:http";
import type {AddressInfo} from "node:net";
import express, {type NextFunction, type Request, type Response} from "express";
import bearerToken from "express-bearer-token";
import jwt from "jsonwebtoken";
import {afterAll, beforeAll, beforeEach, expect, test, vi} from "vitest";
import {databaseRouter, initDB} from "../src/database";

const collection = vi.hoisted(() => ({
    collectionName: "test",
    indexExists: async () => true,
    updateOne: vi.fn(async () => ({acknowledged: true})),
    deleteOne: vi.fn(async () => ({acknowledged: true, deletedCount: 0})),
    documents: [] as {username: unknown; name: string; snippet: object}[],
    find: () => ({toArray: async () => collection.documents}),
    findOne: async (filter: {username: string; name: string}) => collection.documents.find(d => d.username === filter.username && d.name === filter.name) ?? null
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
    vi.clearAllMocks();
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
    collection.updateOne.mockClear();

    expect((await sendSnippet("PUT", "__global__", update)).status).toBe(403);
    expect(collection.updateOne).not.toHaveBeenCalled();
});

test("Deleting fails for a site snippet, but not for a snippet that is already gone", async () => {
    collection.documents = [{username: "__global__", name: "site", snippet: update.snippet}];
    expect((await sendSnippet("DELETE", "alice", {snippetName: "site"})).status).toBe(404);
    expect((await sendSnippet("DELETE", "alice", {snippetName: "gone"})).status).toBe(200);

    // Her own copy of a site snippet
    collection.deleteOne.mockResolvedValueOnce({acknowledged: true, deletedCount: 1});
    expect((await sendSnippet("DELETE", "alice", {snippetName: "site"})).status).toBe(200);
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
