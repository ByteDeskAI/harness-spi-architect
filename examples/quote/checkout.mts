import { quote } from './legacy.mts';

export async function checkout(units: number): Promise<number> {
  return (await quote({ units })).cents;
}
