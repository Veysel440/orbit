const apiUrl = process.env['NEXT_PUBLIC_API_URL'] ?? 'http://localhost:4000';

export default function HomePage() {
  return (
    <main style={{ maxWidth: 720, margin: '4rem auto', padding: '0 1rem' }}>
      <h1>Orbit</h1>
      <p>Faz 0 — boş sayfa. Uygulama arayüzü Faz 5 (M3 Kanban) ile gelir.</p>
      <p>
        API sağlık kontrolü: <a href={`${apiUrl}/health`}>{apiUrl}/health</a>
      </p>
    </main>
  );
}
