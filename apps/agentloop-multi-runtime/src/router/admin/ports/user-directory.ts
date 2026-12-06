export interface AccountUserAdministrationPort {
  request(method: string | undefined, path: string, body: unknown, authorization?: string): Promise<unknown>;
}
