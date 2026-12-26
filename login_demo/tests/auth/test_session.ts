import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = createApp();
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

async function postJson(path: string, body: unknown): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

describe("login_demo session flow", () => {
  it("GET /health returns ok", async () => {
    const response = await fetch(`${baseUrl}/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it("POST /api/login issues an access token for valid credentials", async () => {
    const response = await postJson("/api/login", {
      email: "demo@example.com",
      password: "demo123"
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      accessToken: string;
      user: { id: string; email: string; role: string };
    };
    expect(body.accessToken.startsWith("demo-token.")).toBe(true);
    expect(body.user).toEqual({
      id: "u_1001",
      email: "demo@example.com",
      displayName: "Demo User",
      role: "member"
    });
  });

  it("GET /api/profile accepts the session token issued by login", async () => {
    const loginResponse = await postJson("/api/login", {
      email: "demo@example.com",
      password: "demo123"
    });
    const { accessToken } = (await loginResponse.json()) as { accessToken: string };

    const profileResponse = await fetch(`${baseUrl}/api/profile`, {
      headers: { authorization: `Bearer ${accessToken}` }
    });
    expect(profileResponse.status).toBe(200);
    const body = (await profileResponse.json()) as {
      message: string;
      currentUser: { userId: string; role: string };
    };
    expect(body.message).toBe("Authenticated request");
    expect(body.currentUser).toEqual({ userId: "u_1001", role: "member" });
  });

  it("rejects wrong password and unknown user with 401", async () => {
    const wrongPassword = await postJson("/api/login", {
      email: "demo@example.com",
      password: "wrong"
    });
    expect(wrongPassword.status).toBe(401);
    expect(await wrongPassword.json()).toEqual({ error: "Invalid password" });

    const unknownUser = await postJson("/api/login", {
      email: "nobody@example.com",
      password: "demo123"
    });
    expect(unknownUser.status).toBe(401);
    expect(await unknownUser.json()).toEqual({ error: "User not found" });
  });

  it("rejects missing credentials with 400", async () => {
    const response = await postJson("/api/login", { email: "demo@example.com" });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "email and password are required"
    });
  });

  it("rejects /api/profile without a valid token", async () => {
    const missing = await fetch(`${baseUrl}/api/profile`);
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({ error: "Missing bearer token" });

    const invalid = await fetch(`${baseUrl}/api/profile`, {
      headers: { authorization: "Bearer not-a-token" }
    });
    expect(invalid.status).toBe(401);
    expect(await invalid.json()).toEqual({ error: "Invalid token" });
  });
});
