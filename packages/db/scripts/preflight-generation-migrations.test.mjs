import assert from "node:assert/strict";
import test from "node:test";
import {
  canonicalizeMigrationSql,
  classifyGenerationMigrationState,
  hashMigrationSql,
} from "./preflight-generation-migrations.mjs";

test("canonical migration hash normalizes LF and CRLF without hiding content changes", () => {
  const lf = "select 1;\nselect 2;\n";
  const crlf = "select 1;\r\nselect 2;\r\n";

  assert.equal(canonicalizeMigrationSql(crlf), lf);
  assert.equal(
    hashMigrationSql(lf).canonicalHash,
    hashMigrationSql(crlf).canonicalHash,
  );
  assert.notEqual(
    hashMigrationSql(lf).executionHash,
    hashMigrationSql(crlf).executionHash,
  );
  assert.notEqual(
    hashMigrationSql(lf).canonicalHash,
    hashMigrationSql("select 1;\nselect 3;\n").canonicalHash,
  );
  assert.notEqual(
    hashMigrationSql("select 1;").canonicalHash,
    hashMigrationSql("select 1;\n").canonicalHash,
  );
});

function state(
  schema0028,
  journal0028,
  schema0029,
  journal0029,
  schema0030 = false,
  journal0030 = false,
  schema0031 = false,
  journal0031 = false,
  schema0032 = false,
  journal0032 = false,
  schema0033 = false,
  journal0033 = false,
  schema0034 = false,
  journal0034 = false,
) {
  return [
    {
      tag: "0028",
      schemaPresent: schema0028,
      journalPresent: journal0028,
      hashMismatch: false,
      objectCount: schema0028 ? 2 : 0,
      objectTotal: 2,
      createdAt: journal0028 ? 28 : null,
    },
    {
      tag: "0029",
      schemaPresent: schema0029,
      journalPresent: journal0029,
      hashMismatch: false,
      objectCount: schema0029 ? 3 : 0,
      objectTotal: 3,
      createdAt: journal0029 ? 29 : null,
    },
    {
      tag: "0030",
      schemaPresent: schema0030,
      journalPresent: journal0030,
      hashMismatch: false,
      objectCount: schema0030 ? 11 : 0,
      objectTotal: 11,
      createdAt: journal0030 ? 30 : null,
    },
    {
      tag: "0031",
      schemaPresent: schema0031,
      journalPresent: journal0031,
      hashMismatch: false,
      objectCount: schema0031 ? 1 : 0,
      objectTotal: 1,
      createdAt: journal0031 ? 31 : null,
    },
    {
      tag: "0032",
      schemaPresent: schema0032,
      journalPresent: journal0032,
      hashMismatch: false,
      objectCount: schema0032 ? 3 : 0,
      objectTotal: 3,
      createdAt: journal0032 ? 32 : null,
    },
    {
      tag: "0033",
      schemaPresent: schema0033,
      journalPresent: journal0033,
      hashMismatch: false,
      objectCount: schema0033 ? 5 : 0,
      objectTotal: 5,
      createdAt: journal0033 ? 33 : null,
    },
    {
      tag: "0034",
      schemaPresent: schema0034,
      journalPresent: journal0034,
      hashMismatch: false,
      objectCount: schema0034 ? 4 : 0,
      objectTotal: 4,
      createdAt: journal0034 ? 34 : null,
    },
  ];
}

test("allows a normal 0028 then 0029 then 0030 migration", () => {
  assert.equal(
    classifyGenerationMigrationState(state(false, false, false, false)).code,
    "APPLY_0028_THEN_0029_THEN_0030_THEN_0031_THEN_0032_THEN_0033_THEN_0034",
  );
});

test("allows 0029 and 0030 after a fully journalled 0028", () => {
  assert.equal(
    classifyGenerationMigrationState(state(true, true, false, false)).code,
    "APPLY_0029_THEN_0030",
  );
});

test("allows 0030 after fully journalled 0028 and 0029", () => {
  assert.equal(
    classifyGenerationMigrationState(
      state(true, true, true, true, false, false),
    ).code,
    "APPLY_0030",
  );
});

test("blocks schema without journal", () => {
  assert.equal(
    classifyGenerationMigrationState(state(true, false, false, false)).safe,
    false,
  );
});

test("blocks journal without schema", () => {
  assert.equal(
    classifyGenerationMigrationState(state(false, true, false, false)).safe,
    false,
  );
});

test("blocks a partial migration schema", () => {
  const targets = state(true, true, false, false);
  targets[0].objectCount = 1;
  targets[0].schemaPresent = false;
  assert.equal(
    classifyGenerationMigrationState(targets).code,
    "0028_PARTIAL_SCHEMA",
  );
});

test("blocks a journal timestamp with a different local hash", () => {
  const targets = state(true, true, false, false);
  targets[0].hashMismatch = true;
  assert.equal(
    classifyGenerationMigrationState(targets).code,
    "0028_HASH_MISMATCH",
  );
});

test("accepts a fully applied state", () => {
  assert.equal(
    classifyGenerationMigrationState(
      state(
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
      ),
    ).code,
    "UP_TO_DATE",
  );
});

test("allows 0034 after fully journalled through 0033", () => {
  assert.equal(
    classifyGenerationMigrationState(
      state(
        true, true,
        true, true,
        true, true,
        true, true,
        true, true,
        true, true,
        false, false,
      ),
    ).code,
    "APPLY_0034",
  );
});
