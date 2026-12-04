import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import bcrypt from "bcrypt";
import sharp from "sharp";
import {
  decodeBase64Image,
  defaultHumanFaceEngine,
  resetFaceVerificationEngine,
  setFaceVerificationEngine,
  uploadUserReferenceFace,
  verifyShiftFaceProofToken,
  verifyShiftSelfie,
} from "../../src/services/faceVerification.service.js";
import { setStorageProvider, SupabaseStorageProvider } from "../../src/services/storage.service.js";
import { createShiftService } from "../../src/services/shift.service.js";
import { HttpError } from "../../src/middleware/validation.js";

afterEach(() => {
  resetFaceVerificationEngine();
  setStorageProvider(new SupabaseStorageProvider());
});

async function makeDummyJpegBase64(): Promise<string> {
  const width = 200;
  const height = 200;
  const raw = Buffer.alloc(width * height * 3);
  for (let i = 0; i < raw.length; i++) {
    raw[i] = (i * 73 + (i % 19) * 17) % 256;
  }
  const buf = await sharp(raw, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 80 })
    .toBuffer();
  return `data:image/jpeg;base64,${buf.toString("base64")}`;
}

test("Real @vladmandic/human WASM engine initializes cleanly and rejects blank/non-face images", async () => {
  const blankImg = await sharp({
    create: { width: 140, height: 140, channels: 3, background: { r: 15, g: 15, b: 15 } },
  })
    .jpeg()
    .toBuffer();

  await assert.rejects(
    () => defaultHumanFaceEngine.extractDescriptor(blankImg),
    (err: unknown) => err instanceof HttpError && err.status === 400 && /No clear face detected/i.test(err.message)
  );
});

test("decodeBase64Image rejects stub strings and accepts real image base64 payloads", async () => {
  assert.throws(
    () => decodeBase64Image("verified_selfie_start"),
    (err: unknown) => err instanceof HttpError && err.status === 400
  );
  assert.throws(
    () => decodeBase64Image("file:///tmp/photo.jpg"),
    (err: unknown) => err instanceof HttpError && err.status === 400
  );

  const dataUrl = await makeDummyJpegBase64();
  const decoded = decodeBase64Image(dataUrl);
  assert.equal(decoded.mimeType, "image/jpeg");
  assert.ok(decoded.buffer.length > 500);
});

test("1:1 face verification matches registered face, blocks wrong person (403), and enforces Shift proof tokens & Password Backup", async () => {
  const sellerEmbedding = Array.from({ length: 128 }, (_, i) => Math.sin(i + 1));
  const intruderEmbedding = Array.from({ length: 128 }, (_, i) => Math.cos(i * 3));

  let extractCount = 0;
  setFaceVerificationEngine({
    async extractDescriptor() {
      extractCount += 1;
      // Call 1: Admin reference upload -> sellerEmbedding
      // Call 2: Seller live scan -> sellerEmbedding (matches)
      // Call 3: Intruder live scan -> intruderEmbedding (fails)
      // Call 4: Un-enrolled selfie check -> sellerEmbedding
      return {
        embedding: extractCount === 3 ? intruderEmbedding : sellerEmbedding,
        detectionScore: 0.94,
        realScore: 0.96,
      };
    },
    compareDescriptors(live, ref) {
      const same = live.length === ref.length && Math.abs((live[0] ?? 0) - (ref[0] ?? 0)) < 0.01;
      return same ? 0.89 : 0.24;
    },
  });

  const sampleDataUrl = await makeDummyJpegBase64();

  // 1. Admin uploads seller reference photo -> stores photo URL & embedding
  const enrolled = await uploadUserReferenceFace("seller-1", sampleDataUrl);
  assert.ok(enrolled.facePhotoUrl.includes("user-faces/seller-1"));
  assert.equal(enrolled.faceEmbedding.length, 128);

  // 2. Seller scans live camera at Duty Start -> matches reference -> returns verified proof token
  const matchResult = await verifyShiftSelfie({
    userId: "seller-1",
    purpose: "START",
    facePhotoInput: sampleDataUrl,
    referenceEmbedding: enrolled.faceEmbedding,
    referencePhotoUrl: enrolled.facePhotoUrl,
  });
  assert.equal(matchResult.verified, true);
  assert.equal(matchResult.matched, true);
  assert.equal(matchResult.method, "FACE_MATCH_VERIFIED");
  assert.equal(matchResult.confidence, 0.89);

  // Token cannot be replayed by another user or for END purpose
  const claims = verifyShiftFaceProofToken(matchResult.verificationToken, "seller-1", "START");
  assert.equal(claims.sub, "seller-1");
  assert.throws(
    () => verifyShiftFaceProofToken(matchResult.verificationToken, "seller-2", "START"),
    (err: unknown) => err instanceof HttpError && err.status === 401
  );
  assert.throws(
    () => verifyShiftFaceProofToken(matchResult.verificationToken, "seller-1", "END"),
    (err: unknown) => err instanceof HttpError && err.status === 401
  );

  // 3. Different person scans live camera -> strictly blocked with 403
  await assert.rejects(
    () =>
      verifyShiftSelfie({
        userId: "seller-1",
        purpose: "START",
        facePhotoInput: sampleDataUrl,
        referenceEmbedding: enrolled.faceEmbedding,
        referencePhotoUrl: enrolled.facePhotoUrl,
      }),
    (err: unknown) => err instanceof HttpError && err.status === 403 && /did not match/i.test(err.message)
  );

  // 4. Seller without Admin reference photo still requires 1 clear live face & flags SELFIE_NO_REFERENCE
  const unrefResult = await verifyShiftSelfie({
    userId: "seller-unref",
    purpose: "START",
    facePhotoInput: sampleDataUrl,
    referenceEmbedding: [],
    referencePhotoUrl: null,
  });
  assert.equal(unrefResult.verified, false);
  assert.equal(unrefResult.noReferenceRegistered, true);
  assert.equal(unrefResult.method, "SELFIE_NO_REFERENCE");

  // 5. Shift Service enforces proof tokens & verifies backupPassword via bcrypt
  const realHash = await bcrypt.hash("Femme@2026", 10);
  let activeShiftRecord: any = null;
  let lastCreatedShiftData: any = null;
  let lastUpdatedShiftData: any = null;

  const mockDb: any = {
    user: {
      findUnique: async () => ({
        id: "seller-1",
        passwordHash: realHash,
        facePhotoUrl: enrolled.facePhotoUrl,
        faceEmbedding: enrolled.faceEmbedding,
      }),
    },
    shift: {
      findFirst: async () => activeShiftRecord,
      create: async ({ data }: any) => {
        lastCreatedShiftData = data;
        activeShiftRecord = {
          id: "shift-1",
          sellerId: data.sellerId,
          startTime: new Date("2026-12-01T04:00:00.000Z"),
          endTime: null,
          status: "ACTIVE",
          visits: [],
          ...data,
        };
        return activeShiftRecord;
      },
      update: async ({ data }: any) => {
        lastUpdatedShiftData = data;
        return {
          ...activeShiftRecord,
          ...data,
          endTime: data.endTime ?? new Date("2026-12-01T12:00:00.000Z"),
        };
      },
    },
  };

  const shiftService = createShiftService(mockDb);

  // Missing verification proof is rejected when requireVerification = true
  await assert.rejects(
    () =>
      shiftService.startShift(
        "seller-1",
        { latitude: 19.2, longitude: 72.9, facePhoto: "verified_selfie_start" },
        { requireVerification: true }
      ),
    (err: unknown) => err instanceof HttpError && err.status === 400
  );

  // Wrong backup password is rejected with 401
  await assert.rejects(
    () =>
      shiftService.startShift(
        "seller-1",
        { latitude: 19.2, longitude: 72.9, backupPassword: "WrongPassword1" },
        { requireVerification: true }
      ),
    (err: unknown) => err instanceof HttpError && err.status === 401
  );

  // Valid face proof token starts shift cleanly with confidence & method
  await shiftService.startShift(
    "seller-1",
    {
      latitude: 19.2,
      longitude: 72.9,
      faceVerificationToken: matchResult.verificationToken,
    },
    { requireVerification: true }
  );
  assert.equal(lastCreatedShiftData.startFaceVerified, true);
  assert.equal(lastCreatedShiftData.startFaceMethod, "FACE_MATCH_VERIFIED");
  assert.equal(lastCreatedShiftData.startFaceConfidence, 0.89);

  // Valid Password Backup ends shift cleanly & tags as PASSWORD_BACKUP (startFaceVerified/endFaceVerified = false for audit)
  await shiftService.endShift(
    "seller-1",
    {
      latitude: 19.21,
      longitude: 72.91,
      backupPassword: "Femme@2026",
    },
    { requireVerification: true }
  );
  assert.equal(lastUpdatedShiftData.endFaceVerified, false);
  assert.equal(lastUpdatedShiftData.endFaceMethod, "PASSWORD_BACKUP");
});

test("Anti-spoof live human check blocks identical replay frames, missing challenge, and zero head movement, while allowing genuine 3D head turn", async () => {
  const sellerEmbedding = Array.from({ length: 128 }, (_, i) => Math.sin(i + 2));
  let frameCall = 0;

  setFaceVerificationEngine({
    async extractDescriptor() {
      frameCall += 1;
      // Call 1 & 2 (holding Mobile 2 photo with small hand wobble/pitch tilt 0.05 rad): MUST BE REJECTED
      if (frameCall <= 2) {
        return {
          embedding: sellerEmbedding,
          detectionScore: 0.95,
          realScore: 0.91,
          liveScore: 0.90,
          pose:
            frameCall === 1
              ? { yaw: 0.01, pitch: 0.0, roll: 0.0, noseOffsetRatio: 0.0, boxWidth: 0.35, boxHeight: 0.42 }
              : { yaw: 0.05, pitch: 0.08, roll: 0.06, noseOffsetRatio: 0.02, boxWidth: 0.35, boxHeight: 0.42 },
        };
      }
      // Call 3 (center) & Call 4 (turned head slightly left): genuine 3D yaw & nose shift
      return {
        embedding: sellerEmbedding,
        detectionScore: 0.96,
        realScore: 0.94,
        liveScore: 0.92,
        pose:
          frameCall === 3
            ? { yaw: 0.02, pitch: 0.01, roll: 0.0, noseOffsetRatio: 0.01, boxWidth: 0.36, boxHeight: 0.44 }
            : { yaw: 0.21, pitch: 0.02, roll: 0.0, noseOffsetRatio: 0.14, boxWidth: 0.36, boxHeight: 0.44 },
      };
    },
    compareDescriptors() {
      return 0.91;
    },
  });

  const frame1 = await makeDummyJpegBase64();
  const raw2 = Buffer.alloc(200 * 200 * 3, 128);
  const buf2 = await sharp(raw2, { raw: { width: 200, height: 200, channels: 3 } }).jpeg({ quality: 80 }).toBuffer();
  const frame2 = `data:image/jpeg;base64,${buf2.toString("base64")}`;

  // 1. Missing challengePhoto when requireChallenge=true is rejected
  await assert.rejects(
    () =>
      verifyShiftSelfie({
        userId: "seller-live",
        purpose: "START",
        facePhotoInput: frame1,
        requireChallenge: true,
        referenceEmbedding: sellerEmbedding,
      }),
    (err: unknown) => err instanceof HttpError && err.status === 400 && /Live motion verification/i.test(err.message)
  );

  // 2. Identical frame1 & frame2 (replayed static image) is rejected with 403
  await assert.rejects(
    () =>
      verifyShiftSelfie({
        userId: "seller-live",
        purpose: "START",
        facePhotoInput: frame1,
        challengePhotoInput: frame1,
        challengeType: "TURN_LEFT",
        requireChallenge: true,
        referenceEmbedding: sellerEmbedding,
      }),
    (err: unknown) => err instanceof HttpError && err.status === 403 && /static\/replayed/i.test(err.message)
  );

  // 3. Two different camera frames showing a static photo on phone/laptop (no 3D head movement) -> rejected with 403
  await assert.rejects(
    () =>
      verifyShiftSelfie({
        userId: "seller-live",
        purpose: "START",
        facePhotoInput: frame1,
        challengePhotoInput: frame2,
        challengeType: "TURN_LEFT",
        requireChallenge: true,
        referenceEmbedding: sellerEmbedding,
      }),
    (err: unknown) => err instanceof HttpError && err.status === 403 && /3D head turn not detected/i.test(err.message)
  );

  // 4. Genuine 3D live head turn passes with FACE_MATCH_VERIFIED
  const okRes = await verifyShiftSelfie({
    userId: "seller-live",
    purpose: "START",
    facePhotoInput: frame1,
    challengePhotoInput: frame2,
    challengeType: "TURN_LEFT",
    requireChallenge: true,
    referenceEmbedding: sellerEmbedding,
  });
  assert.equal(okRes.verified, true);
  assert.equal(okRes.matched, true);

  // 5. Real indoor phone selfies with moderate neural scores (e.g. real=0.45, live=0.44) + clear head turn pass cleanly
  let callIndoor = 0;
  setFaceVerificationEngine({
    async extractDescriptor(_buf, opts) {
      callIndoor += 1;
      return {
        embedding: sellerEmbedding,
        detectionScore: 0.90,
        realScore: opts?.requireLive ? 0.45 : 0.22,
        liveScore: opts?.requireLive ? 0.44 : 0.25,
        pose:
          callIndoor === 1
            ? { yaw: 0.01, pitch: 0.0, roll: 0.0, noseOffsetRatio: 0.0, boxWidth: 0.25, boxHeight: 0.30 }
            : { yaw: 0.19, pitch: 0.01, roll: 0.0, noseOffsetRatio: 0.11, boxWidth: 0.25, boxHeight: 0.30 },
      };
    },
    compareDescriptors() {
      return 0.85;
    },
  });

  const indoorOk = await verifyShiftSelfie({
    userId: "seller-live",
    purpose: "START",
    facePhotoInput: frame1,
    challengePhotoInput: frame2,
    challengeType: "TURN_RIGHT",
    requireChallenge: true,
    referenceEmbedding: sellerEmbedding,
  });
  assert.equal(indoorOk.verified, true);
});
