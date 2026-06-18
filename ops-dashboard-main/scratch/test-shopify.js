import 'dotenv/config';
import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');

const shopUrl = "testingdevelopmentstreooo.myshopify.com";
const clientId = process.env.SHOPIFY_STORE_6_CLIENT_ID;
const clientSecret = process.env.SHOPIFY_STORE_6_CLIENT_SECRET;

console.log("Shop URL:", shopUrl);
console.log("Client ID:", clientId);
console.log("Client Secret:", clientSecret ? "PRESENT (length: " + clientSecret.length + ")" : "MISSING");

async function run() {
  try {
    console.log("Fetching token...");
    const res = await fetch(`https://${shopUrl}/admin/oauth/access_token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
      }).toString(),
    });

    console.log("Response status:", res.status);
    const text = await res.text();
    console.log("Response text:", text);
  } catch (err) {
    console.error("Error during fetch:", err);
  }
}

run();
