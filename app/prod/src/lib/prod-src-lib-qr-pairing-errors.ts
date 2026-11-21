import { t } from "./prod-src-lib-i18n.js";
export const qrPairingUnavailableMessage =
  () => t("msg.access_code_not_available_contact_your");

export class QrPairingUnavailableError extends Error {
  constructor() {
    super(qrPairingUnavailableMessage());
    this.name = "QrPairingUnavailableError";
  }
}
