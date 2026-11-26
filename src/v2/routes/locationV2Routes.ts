import { Router } from "express";
import { asyncHandler } from "../common/asyncHandler";
import { locationV2Controller } from "../controllers/locationV2Controller";

const router = Router();

router.get("/search", asyncHandler(locationV2Controller.search));

router.get("/reverse", asyncHandler(locationV2Controller.reverse));

export default router;
