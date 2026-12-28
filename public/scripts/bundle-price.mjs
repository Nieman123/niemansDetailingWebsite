// Some services cost less on the same vehicle as a full detail, such as the Engine Bay Detail ($120 alone,
// $50 with one). The server applies the same rule in functions/appointment-booking.ts.
export const isFullDetail = service => /\b(full detail|the works)\b/i.test(service?.name ?? "");

// Whether an engine bay upgrade the customer picked is now covered by a booked service, so the server drops it
// (withoutBookedEngine in functions/appointment-options.ts) and the estimate shouldn't count it twice.
export function engineUpgradeBooked(items) {
  const engine = items.filter(item => /engine/i.test(item.name));
  const open = items.some(item => isFullDetail(item) && !engine.some(other => (other.vehicleIndex ?? 0) === (item.vehicleIndex ?? 0)));
  return engine.length > 0 && !open;
}

export function pricesFor(service, withFullDetail = false) {
  const cents = withFullDetail && !isFullDetail(service) && service.fullDetailCents != null ? service.fullDetailCents : null;
  if (cents != null) return { sedan: cents, suv_truck: cents, van_3row: cents };
  return service.vehiclePrices ?? { sedan: service.cents, suv_truck: service.cents, van_3row: service.cents };
}
