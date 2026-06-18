async function test() {
  const url = "https://cdn.shopify.com/s/files/1/0553/0107/9240/products/06_1_ccbb3702-9d7b-41d4-ae59-bddeb88d60d9.jpg?v=1739900208";
  console.log("Testing fetch for:", url);
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Accept": "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Referer": new URL(url).origin + "/",
      }
    });
    console.log("Response OK?", res.ok, "Status:", res.status);
    if (!res.ok) {
      console.log("Response text:", await res.text());
    } else {
      console.log("Length:", (await res.arrayBuffer()).byteLength);
    }
  } catch (err) {
    console.error("Fetch failed:", err);
  }
}

test();
