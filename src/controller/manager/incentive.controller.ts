import type { Request, Response } from "express";
import type { ManagerIncentiveService } from "../../services/manager/incentive.service.js";
import type { PublicUser } from "../../services/auth/auth.types.js";
import { idSchema, parseInput } from "../../middleware/validation.js";
import { updateUserTargetSchema } from "../incentive.validation.js";

export function createManagerIncentiveController(service: ManagerIncentiveService) {
  return {
    getIncentives: async (_request: Request, response: Response) => {
      const user = response.locals.authUser as PublicUser;
      const data = await service.getIncentives(user);
      response.json({
        success: true,
        message: "Manager incentive reports retrieved",
        data,
      });
    },

    getTeamSellerDetails: async (request: Request, response: Response) => {
      const manager = response.locals.authUser as PublicUser;
      const sellerId = parseInput(idSchema, request.params["id"]);
      const data = await service.getTeamMemberIncentiveDetails(manager, sellerId);
      response.json({
        success: true,
        message: "Team seller incentive details retrieved",
        data,
      });
    },

    updateTeamSellerTarget: async (request: Request, response: Response) => {
      const manager = response.locals.authUser as PublicUser;
      const sellerId = parseInput(idSchema, request.params["id"]);
      const input = parseInput(updateUserTargetSchema, request.body);
      const data = await service.updateTeamMemberTarget(manager, sellerId, input);
      response.json({
        success: true,
        message:
          input.salesTargetPackets !== null
            ? "Seller sales target updated successfully"
            : "Seller sales target removed",
        data,
      });
    },
  };
}
