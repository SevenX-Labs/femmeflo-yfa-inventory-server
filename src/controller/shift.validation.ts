import { z } from "zod";

export const verifyShiftFaceSchema = z.strictObject({
  facePhoto: z.string().trim().min(32, "Face photo is required").max(7_000_000),
  challengePhoto: z.string().trim().min(32, "Live challenge photo is required").max(7_000_000).optional(),
  challengeType: z.enum(["TURN_LEFT", "TURN_RIGHT", "NOD"]).optional(),
  purpose: z.enum(["START", "END"]).default("START"),
});

export const verifyShiftBiometricSchema = z.strictObject({
  purpose: z.enum(["START", "END"]).default("START"),
});

export const startShiftSchema = z.strictObject({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  address: z.string().trim().max(500).optional(),
  faceVerified: z.boolean().optional(),
  facePhoto: z.string().max(7_000_000).optional(),
  faceConfidence: z.number().optional(),
  faceMethod: z.string().optional(),
  faceVerificationToken: z.string().max(4096).optional(),
  backupPassword: z.string().min(4).max(200).optional(),
});

export const checkInSchema = z.strictObject({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  shopName: z.string().trim().min(1).max(200),
  customerId: z.string().uuid().optional(),
  notes: z.string().trim().max(1000).optional(),
});

export const checkOutSchema = z.strictObject({
  visitId: z.string().uuid(),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  notes: z.string().trim().max(1000).optional(),
  saleDone: z.boolean().optional(),
  customerFeedback: z.string().trim().max(1000).optional(),
  saleId: z.string().uuid().optional(),
});

export const endShiftSchema = z.strictObject({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  address: z.string().trim().max(500).optional(),
  notes: z.string().trim().max(1000).optional(),
  faceVerified: z.boolean().optional(),
  facePhoto: z.string().max(7_000_000).optional(),
  faceConfidence: z.number().optional(),
  faceMethod: z.string().optional(),
  faceVerificationToken: z.string().max(4096).optional(),
  backupPassword: z.string().min(4).max(200).optional(),
});

export const listShiftsQuerySchema = z.strictObject({
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(20),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  sellerId: z.string().uuid().optional(),
  managerId: z.string().uuid().optional(),
  status: z.enum(["ACTIVE", "COMPLETED", "CANCELLED"]).optional(),
});

export type VerifyShiftFaceInput = z.infer<typeof verifyShiftFaceSchema>;
export type VerifyShiftBiometricInput = z.infer<typeof verifyShiftBiometricSchema>;
export type StartShiftInput = z.infer<typeof startShiftSchema>;
export type CheckInInput = z.infer<typeof checkInSchema>;
export type CheckOutInput = z.infer<typeof checkOutSchema>;
export type EndShiftInput = z.infer<typeof endShiftSchema>;
export type ListShiftsQuery = z.infer<typeof listShiftsQuerySchema>;
