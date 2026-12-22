export class AppError extends Error {
  status: number;
  code: string;
  details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
export const badRequest = (m: string, details?: unknown) => new AppError(400, 'BAD_REQUEST', m, details);
export const unauthorized = (m = 'Sign in to continue.') => new AppError(401, 'UNAUTHENTICATED', m);
export const forbidden = (m = 'You do not have permission to do that.') => new AppError(403, 'FORBIDDEN', m);
export const notFound = (what = 'Record') => new AppError(404, 'NOT_FOUND', `${what} not found.`);
export const conflict = (m: string, code = 'CONFLICT') => new AppError(409, code, m);
