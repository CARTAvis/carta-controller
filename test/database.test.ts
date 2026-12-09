import type {AddressInfo} from "node:net";
import express, {type NextFunction, type Request, type Response} from "express";
import {type Db, MongoClient} from "mongodb";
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
        const {databaseRouter, initDB} = await import("../src/database");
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
});
