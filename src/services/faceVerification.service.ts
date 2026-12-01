import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import jwt from "jsonwebtoken";
import sharp from "sharp";
import { CUSTOMER_PHOTO_BUCKET } from "../config/storage.config.js";
import { HttpError } from "../middleware/validation.js";
import { compressImageBuffer, getStorageProvider } from "./storage.service.js";

const require = createRequire(import.meta.url);

export interface ExtractedFaceDescriptor {
  embedding: number[];
  detectionScore: number;
  realScore: number;
}

export interface FaceVerificationEngine {
  extractDescriptor(buffer: Buffer): Promise<ExtractedFaceDescriptor>;
  compareDescriptors(liveEmbedding: number[], referenceEmbedding: number[]): number;
}

export type ShiftFacePurpose = "START" | "END";

export interface ShiftFaceVerificationResult {
  verified: boolean;
  matched: boolean;
  noReferenceRegistered: boolean;
  confidence: number;
  method: string;
  photoUrl: string;
  verificationToken: string;
}

export interface ShiftFaceProofClaims {
  sub: string;
  type: "SHIFT_FACE_PROOF";
  purpose: ShiftFacePurpose;
  photoUrl: string;
  confidence: number;
  method: string;
  verified: boolean;
}

const MAX_FACE_IMAGE_BYTES = 5 * 1024 * 1024;
const MIN_FACE_IMAGE_BYTES = 500;
const FACE_PROOF_ISSUER = "femmeflo-face-verify";

function getFaceMatchThreshold(): number {
  const envThreshold = Number(process.env.FACE_MATCH_THRESHOLD);
  if (Number.isFinite(envThreshold) && envThreshold > 0.2 && envThreshold < 0.99) {
    return envThreshold;
  }
  return 0.55;
}

function getFaceProofSecret(): string {
  const secret = process.env.JWT_SECRET?.trim();
  if (secret && secret.length >= 16) return secret;
  if (process.env.NODE_ENV === "production") {
    throw new HttpError(500, "JWT_SECRET is required for face verification proofs");
  }
  return "femmeflo-dev-face-proof-secret-key-min-32-chars";
}

function cosineSimilarityFallback(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA === 0 || normB === 0) return 0;
  const sim = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Math.max(0, Math.min(1, sim));
}

type HumanModuleShape = {
  Human: new (config?: Record<string, unknown>) => {
    tf: {
      ready: () => Promise<void>;
      tensor4d: (values: Float32Array, shape: [number, number, number, number], dtype: "float32") => unknown;
      dispose: (tensor: unknown) => void;
    };
    load: () => Promise<void>;
    detect: (input: unknown) => Promise<{
      face: Array<{
        faceScore?: number;
        boxScore?: number;
        score?: number;
        real?: number;
        embedding?: number[];
      }>;
    }>;
  };
  match: {
    similarity: (d1: number[], d2: number[], options?: { order?: number; multiplier?: number }) => number;
  };
};

let humanRuntimePromise: Promise<{ instance: InstanceType<HumanModuleShape["Human"]>; match: HumanModuleShape["match"] }> | null = null;

async function getHumanRuntime() {
  if (!humanRuntimePromise) {
    humanRuntimePromise = (async () => {
      const modulePath = path.resolve(process.cwd(), "node_modules/@vladmandic/human/dist/human.node-wasm.js");
      const humanMod = require(modulePath) as HumanModuleShape;
      const modelsDir = pathToFileURL(path.resolve(process.cwd(), "node_modules/@vladmandic/human/models")).href + "/";
      const wasmDir = pathToFileURL(path.resolve(process.cwd(), "node_modules/@tensorflow/tfjs-backend-wasm/dist")).href + "/";

      const instance = new humanMod.Human({
        backend: "wasm",
        modelBasePath: modelsDir,
        wasmPath: wasmDir,
        wasmPlatformFetch: true,
        debug: false,
        async: true,
        cacheModels: true,
        filter: { enabled: false },
        gesture: { enabled: false },
        body: { enabled: false },
        hand: { enabled: false },
        object: { enabled: false },
        segmentation: { enabled: false },
        face: {
          enabled: true,
          detector: { enabled: true, maxDetected: 5, minConfidence: 0.35, return: false, rotation: false },
          mesh: { enabled: true },
          iris: { enabled: false },
          emotion: { enabled: false },
          description: { enabled: true, minConfidence: 0.2 },
          antispoof: { enabled: true },
          liveness: { enabled: false },
        },
      });

      const originalFetch = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.startsWith("file://")) {
          const data = await fs.readFile(new URL(url));
          return new Response(data, { status: 200 });
        }
        return originalFetch(input, init);
      };

      try {
        await instance.tf.ready();
        await instance.load();
      } finally {
        globalThis.fetch = originalFetch;
      }

      return { instance, match: humanMod.match };
    })().catch((err) => {
      humanRuntimePromise = null;
      throw err;
    });
  }
  return humanRuntimePromise;
}

export const defaultHumanFaceEngine: FaceVerificationEngine = {
  async extractDescriptor(buffer: Buffer): Promise<ExtractedFaceDescriptor> {
    const { data, info } = await sharp(buffer)
      .rotate()
      .resize({
        width: 720,
        height: 720,
        fit: "inside",
        withoutEnlargement: true,
      })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    if (info.width < 60 || info.height < 60) {
      throw new HttpError(400, "Photo resolution is too low. Please upload or capture a clearer image.");
    }

    const { instance } = await getHumanRuntime();
    const tensor = instance.tf.tensor4d(
      Float32Array.from(data),
      [1, info.height, info.width, 3],
      "float32"
    );

    let result;
    try {
      result = await instance.detect(tensor);
    } finally {
      instance.tf.dispose(tensor);
    }

    const faces = result.face || [];
    if (faces.length === 0) {
      throw new HttpError(
        400,
        "No clear face detected in the photo. Please ensure your face is well-lit and centered."
      );
    }
    if (faces.length > 1) {
      throw new HttpError(
        400,
        "Multiple faces detected. Please capture or upload a photo showing only one person."
      );
    }

    const face = faces[0]!;
    const detectionScore = Number(face.faceScore ?? face.boxScore ?? face.score ?? 0);
    if (detectionScore < 0.45) {
      throw new HttpError(
        400,
        "Face is unclear or partially covered. Look straight at the camera in good light and try again."
      );
    }

    if (typeof face.real === "number" && face.real < 0.25) {
      throw new HttpError(
        403,
        "Live face check failed (flat screen or photo glare detected). Please scan directly with the live camera."
      );
    }

    const embedding = Array.isArray(face.embedding) ? face.embedding.map(Number) : [];
    if (embedding.length < 16) {
      throw new HttpError(
        400,
        "Could not read facial features clearly. Please capture another clear front-facing photo."
      );
    }

    return {
      embedding,
      detectionScore,
      realScore: typeof face.real === "number" ? face.real : 1.0,
    };
  },

  compareDescriptors(liveEmbedding: number[], referenceEmbedding: number[]): number {
    if (liveEmbedding.length === 0 || referenceEmbedding.length === 0) return 0;
    try {
      const modulePath = path.resolve(process.cwd(), "node_modules/@vladmandic/human/dist/human.node-wasm.js");
      const humanMod = require(modulePath) as HumanModuleShape;
      return humanMod.match.similarity(liveEmbedding, referenceEmbedding, { order: 2, multiplier: 20 });
    } catch {
      return cosineSimilarityFallback(liveEmbedding, referenceEmbedding);
    }
  },
};

let activeFaceEngine: FaceVerificationEngine = defaultHumanFaceEngine;

export function setFaceVerificationEngine(engine: FaceVerificationEngine): void {
  activeFaceEngine = engine;
}

export function resetFaceVerificationEngine(): void {
  activeFaceEngine = defaultHumanFaceEngine;
}

export function decodeBase64Image(rawInput: string): { buffer: Buffer; mimeType: string } {
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed.length < 32) {
    throw new HttpError(400, "Valid face photo data is required.");
  }

  let mimeType = "image/jpeg";
  let base64Payload = trimmed;

  const dataUrlMatch = trimmed.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,(.+)$/is);
  if (dataUrlMatch) {
    mimeType = dataUrlMatch[1]!.toLowerCase() === "image/jpg" ? "image/jpeg" : dataUrlMatch[1]!.toLowerCase();
    base64Payload = dataUrlMatch[2]!;
  } else if (trimmed.startsWith("http://") || trimmed.startsWith("https://") || trimmed.startsWith("file://")) {
    throw new HttpError(400, "Please upload image data (base64) instead of a local URI or stub string.");
  }

  const sanitized = base64Payload.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/=]+$/.test(sanitized)) {
    throw new HttpError(400, "Invalid base64 photo encoding.");
  }

  const buffer = Buffer.from(sanitized, "base64");
  if (buffer.length < MIN_FACE_IMAGE_BYTES) {
    throw new HttpError(400, "Captured face photo is empty or corrupted. Please try again.");
  }
  if (buffer.length > MAX_FACE_IMAGE_BYTES) {
    throw new HttpError(400, "Face photo is too large (max 5 MB).");
  }

  return { buffer, mimeType };
}

export async function uploadUserReferenceFace(
  userKey: string,
  facePhotoInput: string
): Promise<{ facePhotoUrl: string; faceEmbedding: number[] }> {
  const { buffer, mimeType } = decodeBase64Image(facePhotoInput);
  const descriptor = await activeFaceEngine.extractDescriptor(buffer);
  const compressed = await compressImageBuffer(buffer, mimeType);
  const storagePath = `user-faces/${userKey}-${Date.now()}.${compressed.extension}`;
  const uploaded = await getStorageProvider().uploadFile(
    CUSTOMER_PHOTO_BUCKET,
    storagePath,
    compressed.buffer,
    compressed.mimetype
  );

  return {
    facePhotoUrl: uploaded.publicUrl,
    faceEmbedding: descriptor.embedding,
  };
}

export function signShiftFaceProofToken(claims: Omit<ShiftFaceProofClaims, "type">): string {
  return jwt.sign(
    {
      ...claims,
      type: "SHIFT_FACE_PROOF",
    },
    getFaceProofSecret(),
    {
      expiresIn: 180,
      issuer: FACE_PROOF_ISSUER,
    }
  );
}

export function verifyShiftFaceProofToken(
  token: string,
  expectedUserId: string,
  expectedPurpose: ShiftFacePurpose
): ShiftFaceProofClaims {
  try {
    const decoded = jwt.verify(token, getFaceProofSecret(), {
      issuer: FACE_PROOF_ISSUER,
    }) as ShiftFaceProofClaims;
    if (
      !decoded ||
      decoded.type !== "SHIFT_FACE_PROOF" ||
      decoded.sub !== expectedUserId ||
      decoded.purpose !== expectedPurpose
    ) {
      throw new HttpError(401, "Face verification proof does not match this user or shift step.");
    }
    return decoded;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(401, "Face verification expired. Please scan your face again.");
  }
}

export async function verifyShiftSelfie(params: {
  userId: string;
  purpose: ShiftFacePurpose;
  facePhotoInput: string;
  referenceEmbedding: number[];
  referencePhotoUrl?: string | null;
}): Promise<ShiftFaceVerificationResult> {
  const { userId, purpose, facePhotoInput, referenceEmbedding, referencePhotoUrl } = params;
  const { buffer, mimeType } = decodeBase64Image(facePhotoInput);
  const liveDescriptor = await activeFaceEngine.extractDescriptor(buffer);

  let effectiveRefEmbedding = Array.isArray(referenceEmbedding) ? referenceEmbedding : [];

  // Fallback: if a user has a reference photo URL stored without cached embedding, try fetching & indexing it
  if (
    effectiveRefEmbedding.length === 0 &&
    referencePhotoUrl &&
    (referencePhotoUrl.startsWith("https://") || referencePhotoUrl.startsWith("http://")) &&
    !referencePhotoUrl.includes("storage.supabase.local")
  ) {
    try {
      const resp = await fetch(referencePhotoUrl);
      if (resp.ok) {
        const refBuf = Buffer.from(await resp.arrayBuffer());
        const refDesc = await activeFaceEngine.extractDescriptor(refBuf);
        effectiveRefEmbedding = refDesc.embedding;
      }
    } catch {
      // Non-fatal: falls through to SELFIE_NO_REFERENCE below
    }
  }

  let matched = false;
  let verified = false;
  let noReferenceRegistered = false;
  let confidence = Number(liveDescriptor.detectionScore.toFixed(4));
  let method = "SELFIE_NO_REFERENCE";

  if (effectiveRefEmbedding.length > 0) {
    const threshold = getFaceMatchThreshold();
    const similarity = activeFaceEngine.compareDescriptors(liveDescriptor.embedding, effectiveRefEmbedding);
    confidence = Number(similarity.toFixed(4));

    if (similarity < threshold) {
      throw new HttpError(
        403,
        `Face did not match your registered photo (${Math.round(similarity * 100)}% similarity). Look clearly at the camera in good light or use Password Backup.`
      );
    }

    matched = true;
    verified = true;
    method = "FACE_MATCH_VERIFIED";
  } else {
    noReferenceRegistered = true;
  }

  const compressed = await compressImageBuffer(buffer, mimeType);
  const storagePath = `shift-selfies/${userId}/${purpose.toLowerCase()}-${Date.now()}.${compressed.extension}`;
  const uploaded = await getStorageProvider().uploadFile(
    CUSTOMER_PHOTO_BUCKET,
    storagePath,
    compressed.buffer,
    compressed.mimetype
  );

  const verificationToken = signShiftFaceProofToken({
    sub: userId,
    purpose,
    photoUrl: uploaded.publicUrl,
    confidence,
    method,
    verified,
  });

  return {
    verified,
    matched,
    noReferenceRegistered,
    confidence,
    method,
    photoUrl: uploaded.publicUrl,
    verificationToken,
  };
}
