Deno.serve(async () => {
  const r = await fetch('https://api.kraken.com/0/public/Time');
  return Response.json({
    status: r.status,
    cfRay: r.headers.get('cf-ray'),
    body: (await r.text()).slice(0, 300)
  });
});