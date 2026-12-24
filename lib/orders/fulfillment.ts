/** The ways of getting an order a church offers guests, with its defaults. */

export function fulfillmentOffered(brandTokens: unknown) {
  const tokens =
    brandTokens && typeof brandTokens === "object" ? (brandTokens as Record<string, unknown>) : {};
  const flag = (key: string, fallback: boolean) => {
    const value = tokens[key];
    return typeof value === "boolean" ? value : fallback;
  };
  return {
    PICKUP: flag("pickupEnabled", true),
    DELIVERY: flag("deliveryEnabled", false),
    DINE_IN: flag("dineInEnabled", false),
  };
}
