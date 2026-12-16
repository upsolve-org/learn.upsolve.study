import type { PluginSubmission } from "learnharness-plugin-api";
import type { exportSheet } from "./capture.ts";
type Image = Awaited<ReturnType<typeof exportSheet>>;

export const MAX_SUBMISSION_IMAGE_BASE64_BYTES = 10 * 1024 * 1024;

/** Append to the existing native channel. Never change text, selections or JSON. */
export function appendDrawing(input: PluginSubmission, image: Image): PluginSubmission {
  if (
    !image || image.type !== "image" || image.mimeType !== "image/png" ||
    typeof image.data !== "string" || !image.data.length ||
    image.data.length > MAX_SUBMISSION_IMAGE_BASE64_BYTES ||
    !/^[A-Za-z0-9+/=_-]+$/.test(image.data)
  ) {
    throw new Error("Invalid drawing image payload.");
  }
  switch (input.type) {
    case "text": case "thinking": return { ...input, content: { ...input.content, images: [...input.content.images, image] } };
    case "answer": return { ...input, answer: { ...input.answer, images: [...input.answer.images, image] } };
    case "plugin-question-answer": return { ...input, answerImages: [...input.answerImages, image] };
    case "plugin-problem-submission": return { ...input, submissionImages: [...input.submissionImages, image] };
  }
}
