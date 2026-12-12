export interface Order { readonly units: number }
export interface Price { readonly cents: number }
export async function quote(order: Order): Promise<Price> {
  return { cents: 125 * order.units };
}
