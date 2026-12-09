import type { Api } from "grammy";
import type { Message } from "grammy/types";

/**
 * The pictures the bot looks at. It never looks at one on its own: only a picture that takes part in a question
 * (the question's own, the message it replies to or calls the bot in on, an album of either) goes into the answer's
 * prompt, and the model asks to see one further up the conversation when the question is about it (src/bot/assistant.ts).
 * Nothing but Telegram's file id is stored (migration 023); the picture is fetched for the one answer and dropped.
 */

/** The file to look at, and whether it only stands in for the thing (a video's preview frame, a thumbnail). */
export interface ImageRef {
  fileId: string;
  preview: boolean;
}

/** What a message, or a quote of another chat's message (`external_reply`), carries that may hold a picture. */
type Carrier = Partial<Pick<Message, "photo" | "document" | "sticker" | "animation" | "video" | "video_note">>;

/** Pictures one answer looks at: those of the question and those the model asks to see, together. */
export const MAX_PICTURES = 8;

/** The API takes up to 5 MB an image as base64, which this many bytes stay under. */
export const MAX_IMAGE_BYTES = 3_500_000;
/** The API scales a picture down to about this edge anyway, so a bigger size of a photo only costs the download. */
const WANTED_EDGE = 1600;
const IMAGE_MIME = /^image\/(?:jpeg|png|gif|webp)$/i;

export function imageOf(message: Carrier | undefined): ImageRef | null {
  if (!message) return null;
  if (message.photo?.length) {
    const sizes = [...message.photo].sort((a, b) => Math.max(a.width, a.height) - Math.max(b.width, b.height));
    const fitting = sizes.filter((size) => Math.max(size.width, size.height) <= WANTED_EDGE && (size.file_size ?? 0) <= MAX_IMAGE_BYTES);
    return { fileId: (fitting.at(-1) ?? sizes[0]!).file_id, preview: false };
  }
  if (message.sticker) {
    const { sticker } = message;
    if (!sticker.is_animated && !sticker.is_video) return { fileId: sticker.file_id, preview: false };
    return sticker.thumbnail ? { fileId: sticker.thumbnail.file_id, preview: true } : null;
  }
  // A GIF also carries `document`, so it has to be recognized first.
  const moving = message.animation ?? message.video ?? message.video_note;
  if (moving) return moving.thumbnail ? { fileId: moving.thumbnail.file_id, preview: true } : null;
  const { document } = message;
  if (!document?.mime_type?.startsWith("image/")) return null;
  if (IMAGE_MIME.test(document.mime_type) && (document.file_size ?? 0) <= MAX_IMAGE_BYTES) return { fileId: document.file_id, preview: false };
  return document.thumbnail ? { fileId: document.thumbnail.file_id, preview: true } : null;
}

/** What the model is told it looks at, by the message's media type (src/bot/kit.ts's mediaTypeOf). */
export function pictureLabel(mediaType: string | null, preview: boolean): string {
  switch (mediaType) {
    case "photo":
      return "the photo";
    case "sticker":
      return preview ? "a still of the animated sticker" : "the sticker";
    case "GIF":
      return "a still frame of the GIF (you can't watch it)";
    case "video":
      return "the preview frame of the video (you can't watch it)";
    case "video note":
      return "the preview frame of the video message (you can't watch it)";
    default:
      return preview ? "a small preview of the image file (too big to look at whole)" : "the image file";
  }
}

export interface SeenImage {
  mediaType: "image/jpeg" | "image/png" | "image/gif" | "image/webp";
  /** Base64. */
  data: string;
}

/** Fetches a picture by its file id: null when it is not one the API reads, or too big (in bytes or in pixels). */
export type ImageFetcher = (api: Api, fileId: string) => Promise<SeenImage | null>;

/** The API turns down a picture with an edge over this, and the whole request with it. */
export const MAX_IMAGE_EDGE = 8000;

/** Width and height from a PNG, GIF, WebP or JPEG header; null when the header can't be read. */
export function imageSize(bytes: Uint8Array): { width: number; height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const type = sniffImage(bytes);
  try {
    if (type === "image/png") return { width: view.getUint32(16), height: view.getUint32(20) };
    if (type === "image/gif") return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
    if (type === "image/webp") {
      const chunk = String.fromCharCode(...bytes.subarray(12, 16));
      if (chunk === "VP8X") return { width: 1 + (view.getUint32(24, true) & 0xffffff), height: 1 + (view.getUint32(27, true) & 0xffffff) };
      if (chunk === "VP8L") {
        const bits = view.getUint32(21, true);
        return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
      }
      if (chunk === "VP8 ") return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
      return null;
    }
    if (type === "image/jpeg") {
      // The frame header (SOF0..SOF15 but for DHT, JPG and DAC) holds the size; every other segment is skipped by its length.
      let at = 2;
      while (at + 9 < bytes.length) {
        if (bytes[at] !== 0xff) return null;
        const marker = bytes[at + 1]!;
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { width: view.getUint16(at + 7), height: view.getUint16(at + 5) };
        }
        at += 2 + view.getUint16(at + 2);
      }
    }
  } catch {
    return null;
  }
  return null;
}

/** The type by the bytes themselves: a file's name or the type its sender claimed may lie. */
export function sniffImage(bytes: Uint8Array): SeenImage["mediaType"] | null {
  const starts = (...prefix: number[]) => prefix.every((byte, index) => bytes[index] === byte);
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  if (bytes.length > 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  return null;
}

/** What went wrong with a download, by name and code only: the message of an error may hold the link, and the token in it. */
function failure(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && /^[A-Z_]+$/.test(code) ? `${error.name} ${code}` : error.name;
}

/** For Telegram's answer about the file and for the download, each. */
const DOWNLOAD_TIMEOUT_MS = 15_000;

/**
 * Downloads through the Bot API's file link. The link holds the bot's token, so it never leaves this function: not to
 * the model (which gets the bytes) and not to the logs (errors are reworded without it).
 */
export function telegramImageFetcher(token: string): ImageFetcher {
  return async (api, fileId) => {
    // grammY types the signal with its own AbortSignal shim; the platform's one is what it is given at run time.
    const file = await api.getFile(fileId, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) as unknown as Parameters<Api["getFile"]>[1]);
    if (!file.file_path || (file.file_size ?? 0) > MAX_IMAGE_BYTES) return null;
    const download = () => fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    let response: Response;
    try {
      // A dropped connection (fetch's TypeError) is tried once more; a timeout is not.
      response = await download().catch((error: unknown) => {
        if (error instanceof TypeError) return download();
        throw error;
      });
    } catch (error) {
      throw new Error(`the download failed (${failure(error)})`);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`the download failed with HTTP ${response.status}`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > MAX_IMAGE_BYTES) return null;
    const mediaType = sniffImage(bytes);
    const dimensions = imageSize(bytes);
    if (!mediaType || !dimensions || Math.max(dimensions.width, dimensions.height) > MAX_IMAGE_EDGE) return null;
    return { mediaType, data: Buffer.from(bytes).toString("base64") };
  };
}
