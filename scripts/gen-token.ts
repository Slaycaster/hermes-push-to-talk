// Prints a new random ACCESS_TOKEN (288 bits, URL-safe).
import { generateToken } from "../src/auth.ts";

console.log(generateToken());
