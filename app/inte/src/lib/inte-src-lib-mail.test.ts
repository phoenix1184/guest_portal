import assert from "node:assert/strict";
import test from "node:test";

import {
  createOtpEmailSender,
  createOtpEmailDispatcher,
  type OtpEmailTransport
} from "../../../prod/src/lib/prod-src-lib-mail.js";

function createEmailInput() {
  return {
    to: "guest@example.test",
    otpCode: "123456",
    expiresAt: new Date("2030-01-01T12:00:00.000Z"),
    verificationToken: "verification-token",
    accessDurationHours: 24,
    requestType: "initial" as const
  };
}

test("Email dispatcher: recipient-bound outcomes, no retries and no error disclosure", async () => {
  const original = process.env.APP_ENV;
  const input = createEmailInput();
  const cases: Array<{ name: string; info?: unknown; error?: unknown; expected: string }> = [
    { name: "accepted", info: { accepted: [input.to], rejected: [] }, expected: "accepted" },
    { name: "normalized recipient", info: { accepted: [" GUEST@EXAMPLE.TEST "] }, expected: "accepted" },
    { name: "foreign recipient", info: { accepted: ["other@example.test"] }, expected: "outcome_unknown" },
    { name: "rejected recipient", info: { accepted: [], rejected: [input.to] }, expected: "rejected" },
    { name: "contradictory recipient", info: { accepted: [input.to], rejected: [input.to] }, expected: "outcome_unknown" },
    { name: "absent reply", expected: "outcome_unknown" },
    { name: "malformed reply", info: { accepted: input.to, rejected: 123 }, expected: "outcome_unknown" },
    { name: "temporary SMTP rejection", error: { responseCode: 450 }, expected: "rejected" },
    { name: "permanent SMTP rejection", error: { responseCode: 550 }, expected: "rejected" },
    ...["EAUTH", "EENVELOPE", "EMESSAGE"].map(code => ({ name: code, error: { code }, expected: "rejected" })),
    ...["ETIMEDOUT", "ECONNECTION", "ESOCKET"].map(code => ({ name: code, error: { code }, expected: "outcome_unknown" })),
    { name: "unexpected exception", error: new Error("PRIVATE_SMTP_DETAILS"), expected: "outcome_unknown" },
    { name: "invalid status code", error: { responseCode: "550" }, expected: "outcome_unknown" }
  ];
  try {
    process.env.APP_ENV = "production";
    for (const item of cases) {
      let calls = 0;
      const result = await createOtpEmailDispatcher({ async sendMail(message) {
        calls++;
        assert.equal(message.to, input.to);
        if (item.error !== undefined) throw item.error;
        return item.info;
      } })(input);
      assert.equal(result.status, item.expected, item.name);
      assert.equal(calls, 1, item.name);
      if (result.status === "accepted") assert.ok(Number.isFinite(result.acceptedAt.getTime()));
      else assert.equal(result.acceptedAt, null);
      assert.deepEqual(Object.keys(result).sort(), ["acceptedAt", "status"]);
      assert.equal(JSON.stringify(result).includes("PRIVATE_SMTP_DETAILS"), false);
    }
  } finally { if (original === undefined) delete process.env.APP_ENV; else process.env.APP_ENV = original; }
});

test("Email dispatcher: test mode blocks even an injected transport", async () => {
  const original = process.env.APP_ENV;
  let calls = 0;
  try {
    process.env.APP_ENV = "test";
    await assert.rejects(createOtpEmailDispatcher({ async sendMail() { calls++; return { accepted: ["guest@example.test"] }; } })(createEmailInput()),
      /External SMTP transport is blocked/);
    assert.equal(calls, 0);
  } finally { if (original === undefined) delete process.env.APP_ENV; else process.env.APP_ENV = original; }
});

test(
  "blockiert SMTP-Transport im Testmodus vor sendMail",
  async () => {
    const originalAppEnv = process.env.APP_ENV;
    let sendCalls = 0;

    const transport: OtpEmailTransport = {
      async sendMail() {
        sendCalls += 1;
        throw new Error("sendMail darf nicht aufgerufen werden.");
      }
    };

    try {
      process.env.APP_ENV = "test";

      await assert.rejects(
        createOtpEmailSender(transport)(createEmailInput()),
        new Error(
          "External SMTP transport is blocked in APP_ENV=test."
        )
      );

      assert.equal(sendCalls, 0);
    } finally {
      if (originalAppEnv === undefined) {
        delete process.env.APP_ENV;
      } else {
        process.env.APP_ENV = originalAppEnv;
      }
    }
  }
);

test(
  "erzeugt E-Mail-Inhalt und verwendet Transport ausserhalb des Testmodus",
  async () => {
    const originalAppEnv = process.env.APP_ENV;
    const sentMessages: Array<{
      from: string;
      to: string;
      subject: string;
      text: string;
      html: string;
    }> = [];

    const transport: OtpEmailTransport = {
      async sendMail(message) {
        sentMessages.push(message);
      }
    };

    try {
      process.env.APP_ENV = "production";

      await createOtpEmailSender(transport)(createEmailInput());

      assert.equal(sentMessages.length, 1);
      assert.equal(sentMessages[0]?.to, "guest@example.test");
      assert.match(
        sentMessages[0]?.subject ?? "",
        /Bestätige deine E-Mail/
      );
      assert.match(
        sentMessages[0]?.text ?? "",
        /123456/
      );
      assert.match(
        sentMessages[0]?.html ?? "",
        /123456/
      );
    } finally {
      if (originalAppEnv === undefined) {
        delete process.env.APP_ENV;
      } else {
        process.env.APP_ENV = originalAppEnv;
      }
    }
  }
);
