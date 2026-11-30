export interface WebSessionState {
  readonly authToken: string;
  readonly user: { readonly id: string; readonly email: string } | undefined;
  setUser(value: { readonly id: string; readonly email: string } | undefined): void;
  clearIdentity(): void;
}
export function createSessionState(input: {
  storage: Storage;
  authTokenKey: string;
  activeUserKey: string;
}): WebSessionState;
