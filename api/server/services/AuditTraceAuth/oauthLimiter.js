const { isSilentRequest } = require('./silentState');

/**
 * The OAuth router's ONE limiter: the silent pair (the silent start, and the callback of a silent start of
 * this session) is not counted against the address's login budget; every other request goes to the login
 * limiter unchanged. The silent pair has its own budget, per bound user (`silentLimiter`).
 *
 * @param {import('express').RequestHandler} loginLimiter
 * @returns {import('express').RequestHandler}
 */
const createOAuthLimiter = (loginLimiter) => (req, res, next) =>
  isSilentRequest(req) ? next() : loginLimiter(req, res, next);

module.exports = { createOAuthLimiter };
