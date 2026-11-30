import { Schema } from "effect";

import { Timestamp } from "./_shared.ts";

export const MessageInfoEvent = Schema.TaggedStruct("message.info", {
  body: Schema.String,
  timestamp: Timestamp,
});
export type MessageInfoEvent = typeof MessageInfoEvent.Type;

export const MessageWarnEvent = Schema.TaggedStruct("message.warn", {
  body: Schema.String,
  code: Schema.optional(Schema.String).annotate({
    description: "Stable warning code. A warning without one is reported to machines as LANDO_MESSAGE_WARN.",
  }),
  remediation: Schema.optional(Schema.String).annotate({
    description: "What to do about the warning. Renderers print it after the body.",
  }),
  context: Schema.optional(Schema.Record(Schema.String, Schema.String)).annotate({
    description: "String metadata that identifies the warning's source and affected input.",
  }),
  timestamp: Timestamp,
});
export type MessageWarnEvent = typeof MessageWarnEvent.Type;

export const MessageErrorEvent = Schema.TaggedStruct("message.error", {
  body: Schema.String,
  remediation: Schema.optional(Schema.String),
  timestamp: Timestamp,
});
export type MessageErrorEvent = typeof MessageErrorEvent.Type;
