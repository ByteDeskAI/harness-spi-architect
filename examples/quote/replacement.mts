export interface Order { readonly units: number }
export interface Price { readonly cents: number }
export async function quote(order: Order): Promise<Price> {
  const centsPerUnit = 125;
  return { cents: order.units * centsPerUnit };
}
