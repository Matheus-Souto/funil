import { describe, expect, test } from "bun:test";
import { withPreviousValue } from "@/lib/apps/subscription-charges";

type Sub = Parameters<typeof withPreviousValue>[0];

describe("withPreviousValue", () => {
  test("mudanças seguidas no mesmo ciclo mantêm todos os valores ainda na janela", () => {
    const now = new Date("2026-12-05T12:00:00.000Z");
    let sub: Sub = { previousValues: [], nextDueAt: new Date("2026-12-20T03:00:00.000Z"), cycle: "monthly" };
    const valores = [23700, 15000, 14000, 13000, 12000, 11000, 10000, 9000];
    for (const cents of valores.slice(0, -1)) sub = { ...sub, previousValues: withPreviousValue(sub, cents, now) };
    expect(sub.previousValues.map((e) => e.cents)).toEqual(valores.slice(0, -1));
  });

  test("entrada com janela vencida sai", () => {
    const sub: Sub = {
      previousValues: [{ cents: 23700, dueUntil: "2026-01-01T00:00:00.000Z" }],
      nextDueAt: null,
      cycle: "monthly",
    };
    expect(withPreviousValue(sub, 15000, new Date("2026-12-05T12:00:00.000Z")).map((e) => e.cents)).toEqual([15000]);
  });
});
