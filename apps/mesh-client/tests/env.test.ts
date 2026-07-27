import { describe, expect, it } from "vitest";
import { clientEnvDefaults } from "../src/env.js";

describe("clientEnvDefaults", () => {
  it("has no url default with an empty environment", () => {
    expect(clientEnvDefaults({})).toEqual({
      url: undefined,
      logDir: undefined,
      logName: undefined,
      logLevel: undefined,
    });
  });

  it("reads MESH_NODE_URL and the logging variables", () => {
    expect(
      clientEnvDefaults({
        MESH_NODE_URL: "http://127.0.0.1:8787",
        MESH_LOG_DIR: ".logs",
        MESH_LOG_NAME: "client-1",
        MESH_LOG_LEVEL: "warn",
      }),
    ).toEqual({
      url: "http://127.0.0.1:8787",
      logDir: ".logs",
      logName: "client-1",
      logLevel: "warn",
    });
  });
});
