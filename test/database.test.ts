import type {AddressInfo} from "node:net";
import express, {type NextFunction, type Request, type Response} from "express";
import {type Db, MongoClient} from "mongodb";
import {afterAll, beforeAll, beforeEach, describe, expect, test, vi} from "vitest";
import winston from "winston";

// These tests need a MongoDB server. They are skipped when CARTA_TEST_MONGODB_URI is not set.
const testConfig = vi.hoisted(() => ({
    uri: process.env.CARTA_TEST_MONGODB_URI ?? "",
    databaseName: `carta_controller_test_${process.pid}`
}));

vi.mock("../src/config", () => ({
    ServerConfig: {database: {uri: testConfig.uri, databaseName: testConfig.databaseName}},
    RuntimeConfig: {}
}));

// The user of a request is the value of the x-test-user header.
vi.mock("../src/auth", () => ({
    authGuard: (req: Request & {username?: string}, _res: Response, next: NextFunction) => {
        req.username = req.header("x-test-user");
        next();
    }
}));

describe.skipIf(!testConfig.uri)("database routes", () => {
    let client: MongoClient;
    let db: Db;
    let baseUrl: string;
    let server: ReturnType<express.Express["listen"]>;

    const request = async (method: string, path: string, body?: unknown, user = "alice") => {
        const res = await fetch(`${baseUrl}/api/database${path}`, {
            method,
            headers: {"content-type": "application/json", "x-test-user": user},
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
        app.use("/api/database", express.json(), databaseRouter);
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
        for (const name of ["layouts", "snippets", "workspaces"]) {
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
});
