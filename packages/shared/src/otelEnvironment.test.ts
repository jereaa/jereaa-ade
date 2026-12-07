import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import * as OtelEnvironment from "./otelEnvironment.ts";

const load = (env: Record<string, string>) =>
  OtelEnvironment.load.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))));

const SPEC_OFF =
  "OTEL_SDK_DISABLED is set, so no telemetry is exported, whatever configured it; set T3CODE_OTEL_SDK_DISABLED=false to export anyway";
const T3_OFF =
  "T3CODE_OTEL_SDK_DISABLED is set, so no telemetry is exported, whatever configured it";

describe("OtelEnvironment", () => {
  it.effect.each([
    { name: "spec true", env: { OTEL_SDK_DISABLED: "true" }, disabled: true, warnings: [SPEC_OFF] },
    { name: "t3 1", env: { T3CODE_OTEL_SDK_DISABLED: "1" }, disabled: true, warnings: [T3_OFF] },
    {
      name: "t3 false overrides spec true",
      env: { T3CODE_OTEL_SDK_DISABLED: "false", OTEL_SDK_DISABLED: "true" },
      disabled: false,
      warnings: [],
    },
  ])("$name", ({ env, disabled, warnings }) =>
    Effect.gen(function* () {
      const resolved = yield* load(env);
      assert.strictEqual(resolved.disabled, disabled);
      assert.deepStrictEqual(resolved.warnings, warnings);
    }),
  );

  it.effect.each([
    {
      name: "a percent-encoded list",
      env: { OTEL_RESOURCE_ATTRIBUTES: "team=core,message=hello%20world" },
      resourceAttributes: { team: "core", message: "hello world" },
      warnings: [],
    },
  ])("resource attributes: $name", ({ env, resourceAttributes, warnings }) =>
    Effect.gen(function* () {
      const resolved = yield* load(env);
      assert.deepStrictEqual(resolved.resourceAttributes, resourceAttributes);
      assert.deepStrictEqual(resolved.warnings, warnings);
    }),
  );

  describe("endpoints", () => {
    const urlOf = (signal: OtelEnvironment.OtelSignal) =>
      OtelEnvironment.OtelSignal.$match(signal, {
        Export: ({ url }) => url,
        Off: () => "Off",
        Unset: () => "Unset",
      });
    it.effect.each([
      {
        name: "generic endpoint appends each signal's path, keeping the query",
        env: { OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector:4318/base?api_key=secret" },
        traces: "https://collector:4318/base/v1/traces?api_key=secret",
        metrics: "https://collector:4318/base/v1/metrics?api_key=secret",
        logs: "https://collector:4318/base/v1/logs?api_key=secret",
        warnings: [],
      },
      {
        name: "a per-signal endpoint beats the generic one",
        env: {
          OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://tempo:4318/custom",
          OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector:4318/base",
        },
        traces: "https://tempo:4318/custom",
        metrics: "https://collector:4318/base/v1/metrics",
        logs: "https://collector:4318/base/v1/logs",
        warnings: [],
      },
      {
        name: "the kill switch wins outright over a valid endpoint",
        env: {
          T3CODE_OTEL_SDK_DISABLED: "true",
          OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector:4318/base",
        },
        traces: "Unset",
        metrics: "Unset",
        logs: "Unset",
        warnings: [T3_OFF],
      },
      {
        name: "an exporter of none turns off only its signal",
        env: {
          OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector:4318",
          OTEL_LOGS_EXPORTER: "none",
        },
        traces: "https://collector:4318/v1/traces",
        metrics: "https://collector:4318/v1/metrics",
        logs: "Off",
        warnings: [],
      },
    ])("$name", ({ env, traces, metrics, logs, warnings }) =>
      Effect.gen(function* () {
        const resolved = yield* load(env);
        assert.strictEqual(urlOf(resolved.traces), traces);
        assert.strictEqual(urlOf(resolved.metrics), metrics);
        assert.strictEqual(urlOf(resolved.logs), logs);
        assert.deepStrictEqual(resolved.warnings, warnings);
      }),
    );

    const ENDPOINT = { OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector:4318" };
    const exportOf = (signal: OtelEnvironment.OtelSignal): unknown =>
      OtelEnvironment.OtelSignal.$match(signal, {
        Export: ({ protocol, headers }) => ({ protocol, headers }),
        Off: () => "Off",
        Unset: () => "Unset",
      });
    it.effect.each([
      {
        name: "a per-signal protocol and headers beat the generic ones",
        env: {
          ...ENDPOINT,
          OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
          OTEL_EXPORTER_OTLP_HEADERS: "api-key=shared",
          OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "http/protobuf",
          OTEL_EXPORTER_OTLP_TRACES_HEADERS: "api-key=traces%20only",
        },
        traces: { protocol: "http/protobuf", headers: { "api-key": "traces only" } },
        logs: { protocol: "http/json", headers: { "api-key": "shared" } },
        warnings: [],
      },
    ])("$name", ({ env, traces, logs, warnings }) =>
      Effect.gen(function* () {
        const resolved = yield* load(env);
        assert.deepStrictEqual(exportOf(resolved.traces), traces);
        assert.deepStrictEqual(exportOf(resolved.logs), logs);
        assert.deepStrictEqual(resolved.warnings, warnings);
      }),
    );
  });

  describe("resolveSignalEndpoint", () => {
    const t3Export = {
      protocol: "http/json",
      headers: { "x-key": "t3" },
      exportIntervalMs: 5_000,
    } as const;
    it("blocks environment, saved-setting, and desktop-bootstrap exporters", () => {
      const otel = {
        ...OtelEnvironment.none,
        traces: OtelEnvironment.OtelSignal.Export({
          url: "http://otel:4318/v1/traces",
          variable: "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
          protocol: "http/protobuf",
          headers: undefined,
        }),
      };
      assert.isUndefined(
        OtelEnvironment.resolveSignalEndpoint(
          otel,
          "traces",
          { url: undefined, export: t3Export },
          {
            bootstrapUrl: "http://desktop:4318/v1/traces",
            settingsUrl: "http://settings:4318/v1/traces",
          },
        ),
      );
      assert.isUndefined(
        OtelEnvironment.resolveSignalEndpoint(
          OtelEnvironment.none,
          "traces",
          { url: "http://t3:4318/v1/traces", export: t3Export },
          {
            bootstrapUrl: "http://desktop:4318/v1/traces",
            settingsUrl: "http://settings:4318/v1/traces",
          },
        ),
      );
      assert.isUndefined(
        OtelEnvironment.resolveSignalEndpoint(
          { ...OtelEnvironment.none, traces: OtelEnvironment.OtelSignal.Unset() },
          "logs",
          { url: undefined, export: t3Export },
          {
            bootstrapUrl: "http://desktop:4318/v1/logs",
            settingsUrl: "http://settings:4318/v1/logs",
          },
        ),
      );
    });

    it.effect("does not export configured endpoints from the current build", () =>
      Effect.gen(function* () {
        const otel = yield* load({ OTEL_LOGS_EXPORTER: "none" });
        const t3 = {
          url: undefined,
          export: { protocol: "http/json", headers: undefined, exportIntervalMs: 10_000 },
        } as const;
        assert.isUndefined(
          OtelEnvironment.resolveSignalEndpoint(otel, "logs", t3, {
            bootstrapUrl: undefined,
            settingsUrl: "http://settings:4318/v1/logs",
          }),
        );
        assert.isUndefined(
          OtelEnvironment.resolveSignalEndpoint(otel, "traces", t3, {
            bootstrapUrl: undefined,
            settingsUrl: "http://settings:4318/v1/traces",
          }),
        );
      }),
    );
  });
});

describe("isRelayTracingEnabled", () => {
  it("remains disabled regardless of environment overrides", () => {
    for (const env of [
      {},
      { DO_NOT_TRACK: "0", T3CODE_TELEMETRY_ENABLED: "true" },
      { T3CODE_OTEL_SDK_DISABLED: "false", OTEL_SDK_DISABLED: "false" },
      { CI: "true", T3CODE_TELEMETRY_ENABLED: "true" },
    ]) {
      assert.isTrue(OtelEnvironment.isDoNotTrackSet(env));
      assert.isFalse(OtelEnvironment.isRelayTracingEnabled(env));
    }
  });
});
