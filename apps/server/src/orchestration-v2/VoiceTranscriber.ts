import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS } from "@t3tools/contracts/speech";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as SpeechService from "../speech/SpeechService.ts";

// Titles wait for this, and a recording that takes longer also holds up dictation.
const TRANSCRIPTION_TIMEOUT = "20 seconds";
const WAV_HEADER_BYTES = 44;

type TranscribeVoice = (attachment: ChatAttachment) => Effect.Effect<string | undefined>;

/** What a recorded voice message says, or undefined when this machine cannot transcribe it. */
export class VoiceTranscriber extends Context.Reference<TranscribeVoice>(
  "t3/orchestration-v2/VoiceTranscriber",
  {
    defaultValue: () => () => Effect.undefined,
  },
) {}

/** Puts each transcript where its recording's chip was, and drops the recordings it replaced. */
export const withVoiceTranscripts = Effect.fn("VoiceTranscriber.withVoiceTranscripts")(function* (
  transcribe: TranscribeVoice,
  message: OrchestrationV2ConversationMessage,
) {
  const transcripts = new Map<string, string>();
  for (const attachment of message.attachments) {
    if (voiceMessageDuration(attachment) === null) continue;
    const transcript = yield* transcribe(attachment);
    if (transcript) transcripts.set(attachment.id, transcript);
  }
  if (transcripts.size === 0) return message;

  const attachmentIds = new Map(
    (message.context?.records ?? []).flatMap((record) =>
      record.kind === "file" && "attachmentId" in record
        ? [[record.contextId, record.attachmentId] as const]
        : [],
    ),
  );
  const unplaced = new Map(transcripts);
  const prose = isAttachmentOnlyBootstrapPrompt(message.text) ? "" : message.text;
  const text = replaceComposerContextReferences(prose, (reference) => {
    const id = reference.kind === "file" ? attachmentIds.get(reference.contextId) : undefined;
    const transcript = id === undefined ? undefined : transcripts.get(id);
    if (id === undefined || transcript === undefined) return reference.source;
    unplaced.delete(id);
    return transcript;
  });
  return {
    ...message,
    text: [text.trim(), ...unplaced.values()].filter(Boolean).join("\n\n"),
    attachments: message.attachments.filter((attachment) => !transcripts.has(attachment.id)),
  };
});

/** Uses only the speech model installed here, so a recording is never sent to a cloud service. */
export const layer = Layer.effect(
  VoiceTranscriber,
  Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    const fileSystem = yield* FileSystem.FileSystem;
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;

    // A thread is titled again after its first reply, and failed titles are retried.
    const transcripts = yield* Cache.makeWith(
      Effect.fn("VoiceTranscriber.transcribe")(function* (path: string) {
        const bytes = yield* fileSystem.readFile(path);
        const text = yield* (
          path.endsWith(".m4a")
            ? speech.transcribe(bytes, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, "m4a")
            : speech.transcribe(
                bytes.subarray(WAV_HEADER_BYTES),
                DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
                "pcm16",
              )
        ).pipe(
          Effect.retry({
            while: (error) => error._tag === "SpeechBusyError",
            schedule: Schedule.spaced("1 second"),
          }),
          Effect.timeout(TRANSCRIPTION_TIMEOUT),
        );
        return text.trim();
      }),
      {
        capacity: 32,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
      },
    );

    return (attachment) => {
      const path = resolveAttachmentPath({ attachmentsDir, attachment });
      if (path === null) return Effect.undefined;
      return Cache.get(transcripts, path).pipe(
        Effect.catchTags({
          SpeechModelNotFoundError: () => Effect.undefined,
          SpeechUnsupportedPlatformError: () => Effect.undefined,
        }),
        Effect.catch((cause) =>
          Effect.logWarning("Voice message transcription failed", {
            attachmentId: attachment.id,
            cause,
          }).pipe(Effect.as(undefined)),
        ),
      );
    };
  }),
);
