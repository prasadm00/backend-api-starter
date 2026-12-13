import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert";
import app from "../app.js";
import { env } from "../config/env.js";
import { getGoogleAuthUrl } from "../modules/auth/google.service.js";
import { testRequest } from "./testHelper.js";

// Browser mode: with FRONTEND_URL set, the callback redirects instead of returning JSON.
describe("Google callback in browser-redirect mode", () => {
  const original = env.FRONTEND_URL;
  const originalId = env.GOOGLE_CLIENT_ID;
  const originalSecret = env.GOOGLE_CLIENT_SECRET;
  const originalCallback = env.GOOGLE_CALLBACK_URL;

  beforeEach(() => {
    env.FRONTEND_URL = "http://localhost:5180";
    env.GOOGLE_CLIENT_ID = "test-client.apps.googleusercontent.com";
    env.GOOGLE_CLIENT_SECRET = "test-secret";
    env.GOOGLE_CALLBACK_URL =
      "http://localhost:3000/api/v1/auth/google/callback";
  });
  afterEach(() => {
    env.FRONTEND_URL = original;
    env.GOOGLE_CLIENT_ID = originalId;
    env.GOOGLE_CLIENT_SECRET = originalSecret;
    env.GOOGLE_CALLBACK_URL = originalCallback;
  });

  it("redirects to the login page with a code (not a message) when state is missing", async () => {
    const res = await testRequest(app).get(
      "/api/v1/auth/google/callback?code=abc",
    );
    assert.strictEqual(res.status, 303);
    assert.strictEqual(
      res.headers.location,
      "http://localhost:5180/login?oauth_error=UNAUTHORIZED",
    );
  });

  it("does not accept forged mock identity parameters", async () => {
    const res = await testRequest(app).get(
      "/api/v1/auth/google/callback?mockSub=forged&mockEmail=attacker@example.com",
    );
    assert.strictEqual(res.status, 303);
    assert.match(String(res.headers.location), /oauth_error=UNAUTHORIZED$/);
    assert.ok(!res.headers["set-cookie"]?.toString().includes("refreshToken="));
  });

  it("reports CANCELLED when the user declines consent on Google", async () => {
    const { url, cookie } = getGoogleAuthUrl("login");
    const state = new URL(url).searchParams.get("state")!;
    const res = await testRequest(app)
      .get(`/api/v1/auth/google/callback?error=access_denied&state=${state}`)
      .set("Cookie", `google_oauth_flow=${cookie}`);
    assert.strictEqual(res.status, 303);
    assert.strictEqual(
      res.headers.location,
      "http://localhost:5180/login?oauth_error=CANCELLED",
    );
  });

  it("sends link-mode failures back to the account page", async () => {
    const { url, cookie } = getGoogleAuthUrl(
      "link",
      "00000000-0000-4000-8000-000000000000",
    );
    const state = new URL(url).searchParams.get("state")!;
    const res = await testRequest(app)
      .get(`/api/v1/auth/google/callback?error=access_denied&state=${state}`)
      .set("Cookie", `google_oauth_flow=${cookie}`);
    assert.strictEqual(
      res.headers.location,
      "http://localhost:5180/account?google_error=CANCELLED",
    );
  });
});
