import {expect, test} from "vitest";
import {getRuntimeConfig} from "../src/runtimeConfig";
import type {CartaServerConfig} from "../src/types";

const serverConfig = (database: Partial<CartaServerConfig["database"]>) => ({authProviders: {}, database}) as CartaServerConfig;

test.each([
    [{uri: "mongodb://localhost:27017", enabled: true}, "readWrite"],
    [{uri: "mongodb://localhost:27017"}, "readWrite"],
    [{uri: "mongodb://localhost:27017", enabled: false}, "none"]
])("reports where the frontend keeps user data, for the database config %o", (database, expected) => {
    expect(getRuntimeConfig(serverConfig(database)).database).toBe(expected);
});
