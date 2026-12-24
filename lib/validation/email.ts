import { z } from "zod";

const address = z.string().email();

/** One plain address, with no display name and no list. */
export const isEmail = (value: string) => address.safeParse(value).success;
