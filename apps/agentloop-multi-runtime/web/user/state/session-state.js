/**
 * Browser session authority shared by page orchestration and API clients.
 * It contains cloud identity session credentials, but no DOM or
 * transport behavior.
 */
export function createSessionState({ storage, authTokenKey, activeUserKey }) {
  let user;
  return {
    get authToken() { return storage.getItem(authTokenKey) || ""; },
    get user() { return user; },
    setUser(value) { user = value; },
    clearIdentity() {
      user = undefined;
      storage.removeItem(authTokenKey);
      storage.removeItem(activeUserKey);
    },
  };
}
