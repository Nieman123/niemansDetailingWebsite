// Some services cost less on the same vehicle as a full detail, such as the Engine Bay Detail ($120 alone,
// $50 with one). The server applies the same rule in functions/appointment-booking.ts.
export const isFullDetail = service => /\b(full detail|the works)\b/i.test(service?.name ?? "");

export function pricesFor(service, withFullDetail = false) {
  const cents = withFullDetail && !isFullDetail(service) && service.fullDetailCents != null ? service.fullDetailCents : null;
  if (cents != null) return { sedan: cents, suv_truck: cents, van_3row: cents };
  return service.vehiclePrices ?? { sedan: service.cents, suv_truck: service.cents, van_3row: service.cents };
}
