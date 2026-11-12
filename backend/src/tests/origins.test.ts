import { test } from "node:test";
import assert from "node:assert/strict";
import { originProblem, splitOrigins } from "../config/origins.js";

test("origin lists are trimmed and empty entries ignored", () => {
  assert.deepEqual(splitOrigins("https://a.example.com, https://b.example.com ,, "), [
    "https://a.example.com",
    "https://b.example.com"
  ]);
  assert.deepEqual(splitOrigins(undefined), []);
});

test("production rejects loopback, plain HTTP, and paths", () => {
  assert.equal(originProblem("https://admin.example.com", true), null);
  assert.match(originProblem("http://admin.example.com", true) ?? "", /HTTPS/);
  assert.match(originProblem("https://localhost:3001", true) ?? "", /localhost/);
  assert.match(originProblem("http://127.0.0.1:3003", true) ?? "", /localhost/);
  assert.match(originProblem("https://admin.example.com/app", true) ?? "", /bare origin/);
  assert.match(originProblem("not-a-url", true) ?? "", /absolute URL/);
});

test("development accepts local app origins but still rejects paths", () => {
  assert.equal(originProblem("http://127.0.0.1:3001", false), null);
  assert.equal(originProblem("http://192.168.1.20:3003", false), null);
  assert.match(originProblem("http://127.0.0.1:3001/dashboard", false) ?? "", /bare origin/);
});
