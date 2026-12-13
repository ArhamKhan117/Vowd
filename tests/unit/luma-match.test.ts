import { describe, expect, it } from "vitest";
import { matchLumaCsv, parseCsv } from "@/lib/server/services/luma-match";
import { makeTestEnv, seedEvent, seedHost, seedRsvp } from "../helpers/ctx";

describe("Luma CSV matching", () => {
  it("parses quoted fields, doubled quotes and CRLF", () => {
    expect(parseCsv('name,email\r\n"Okafor, Ada","ada@x.org"\r\n"Say ""hi""",b@x.org\n')).toEqual([
      ["name", "email"],
      ["Okafor, Ada", "ada@x.org"],
      ['Say "hi"', "b@x.org"],
    ]);
  });

  it("matches Luma registrants to bonded RSVPs by email", () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const held = seedRsvp(env, ev, { state: "held" });
    const other = seedRsvp(env, ev, { state: "reserved" });
    const heldEmail = (env.ctx.db.prepare("SELECT email FROM guests WHERE id = ?").get(held.guest_id) as { email: string }).email;
    const csv = `﻿api_id,name,first_name,last_name,email,approval_status\nx1,Ada Okafor,Ada,Okafor,${heldEmail.toUpperCase()},approved\nx2,Lone Wolf,Lone,Wolf,lone@example.org,approved\nx3,Ada Again,,,${heldEmail},approved\n`;
    const r = matchLumaCsv(env.ctx, ev, csv);
    expect(r.lumaGuests).toBe(2);
    expect(r.matched).toBe(1);
    expect(r.lumaWithoutBond).toBe(1);
    expect(r.rows.find((x) => x.email === heldEmail.toLowerCase())?.vowd).toBe("held");
    expect(r.bondedNotOnLuma.map((b) => b.ticketId)).toEqual([other.ticket_id]);
  });

  it("refuses a file without an email column", () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    expect(() => matchLumaCsv(env.ctx, ev, "name,phone\nA,1\n")).toThrow(/email column/);
  });
});
