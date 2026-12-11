import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildIceServers,
  DEFAULT_STUN_URLS,
  hasTurnConfigured,
} from "../src/lib/webrtc.ts";

describe("WebRTC ICE server configuration (STUN + optional TURN)", () => {
  it("returns default STUN servers when no TURN env vars are configured", () => {
    const servers = buildIceServers({});
    assert.equal(servers.length, 1);
    assert.deepEqual(servers[0].urls, [...DEFAULT_STUN_URLS]);
    assert.equal(hasTurnConfigured({}), false);
  });

  it("appends a single TURN server with credentials when NEXT_PUBLIC_TURN_URL is set", () => {
    const env = {
      NEXT_PUBLIC_TURN_URL: "  turn:relay.example.com:3478  ",
      NEXT_PUBLIC_TURN_USERNAME: "booth-user",
      NEXT_PUBLIC_TURN_CREDENTIAL: "booth-pass",
    };
    const servers = buildIceServers(env);
    assert.equal(hasTurnConfigured(env), true);
    assert.equal(servers.length, 2);
    assert.deepEqual(servers[1], {
      urls: "turn:relay.example.com:3478",
      username: "booth-user",
      credential: "booth-pass",
    });
  });

  it("supports comma-separated TURN/TURNS URLs", () => {
    const env = {
      NEXT_PUBLIC_TURN_URL:
        "turn:relay.example.com:3478, turns:relay.example.com:5349",
      NEXT_PUBLIC_TURN_USERNAME: "u",
      NEXT_PUBLIC_TURN_CREDENTIAL: "p",
    };
    const servers = buildIceServers(env);
    assert.equal(servers.length, 2);
    assert.deepEqual(servers[1].urls, [
      "turn:relay.example.com:3478",
      "turns:relay.example.com:5349",
    ]);
  });
});
