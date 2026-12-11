import { http, passthrough } from "msw";

// The fixture edge routes to ordinary IAM and the protected worker using the same real session.
export const mockHandlers = [http.all("/api/v1/*", () => passthrough())];
export const createQaMockHandlers = async () => mockHandlers;
