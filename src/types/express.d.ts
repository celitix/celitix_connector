export {};

declare global {
  namespace Express {
    interface Request {
      /** The panel account, set by requirePanelUser from the login token only. */
      userSrno?: number;
    }
  }
}
