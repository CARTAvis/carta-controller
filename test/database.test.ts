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
    deleteOne: vi.fn(async () => ({acknowledged: true, deletedCount: 0}))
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
});

function sendSnippet(method: string, username: string, body: object) {
    const token = jwt.sign({iss: "test", username}, "secret");
    return fetch(`http://localhost:${(server.address() as AddressInfo).port}/snippet`, {
        method,
        headers: {Authorization: `Bearer ${token}`, "Content-Type": "application/json"},
        body: JSON.stringify(body)
    });
}

const update = {snippetName: "a", snippet: {snippetVersion: 1, frontendVersion: "v5", code: ""}};

test("A user with the name that owns the site snippets cannot write snippets", async () => {
    expect((await sendSnippet("PUT", "alice", update)).status).toBe(200);
    collection.updateOne.mockClear();

    expect((await sendSnippet("PUT", "__global__", update)).status).toBe(403);
    expect(collection.updateOne).not.toHaveBeenCalled();
});

test("Deleting a site snippet fails, because the user has no snippet with that name", async () => {
    expect((await sendSnippet("DELETE", "alice", {snippetName: "site"})).status).toBe(404);

    collection.deleteOne.mockResolvedValueOnce({acknowledged: true, deletedCount: 1});
    expect((await sendSnippet("DELETE", "alice", {snippetName: "own"})).status).toBe(200);
});
