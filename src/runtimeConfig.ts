import * as url from "node:url";
import type {CartaRuntimeConfig, CartaServerConfig} from "./types";

// Returns the runtime config that the frontend reads from /config.
export function getRuntimeConfig(serverConfig: CartaServerConfig): CartaRuntimeConfig {
    const runtimeConfig: CartaRuntimeConfig = {
        database: serverConfig.database?.enabled === false ? "none" : "readWrite"
    };
    runtimeConfig.dashboardAddress = serverConfig.dashboardAddress || "/dashboard";
    runtimeConfig.apiAddress = serverConfig.apiAddress || "/api";
    if (serverConfig.authProviders.external) {
        runtimeConfig.tokenRefreshAddress = serverConfig.authProviders.external.tokenRefreshAddress;
        runtimeConfig.logoutAddress = serverConfig.authProviders.external.logoutAddress;
    } else {
        runtimeConfig.tokenRefreshAddress = `${runtimeConfig.apiAddress}/auth/refresh`;
        runtimeConfig.logoutAddress = `${runtimeConfig.apiAddress}/auth/logout`;
    }
    if (runtimeConfig.tokenRefreshAddress) {
        const authUrl = url.parse(runtimeConfig.tokenRefreshAddress);
        runtimeConfig.authPath = authUrl.pathname ?? "";
    }
    return runtimeConfig;
}
