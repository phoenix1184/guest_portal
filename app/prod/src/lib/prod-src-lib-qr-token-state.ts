export type QrTokenState = {
  status: string;
  expiresAt: Date;
  reservationExpiresAt: Date | null;
};

export function shouldExpireQrToken(
  token: QrTokenState,
  now: Date
): boolean {
  if (token.status === "available") {
    return token.expiresAt <= now;
  }

  if (token.status === "reserved") {
    return (
      token.reservationExpiresAt !== null &&
      token.reservationExpiresAt <= now
    );
  }

  return false;
}
