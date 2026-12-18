import './style.css';

document.querySelector<HTMLDivElement>('#app')!.innerHTML = `
  <main>
    <div class="mark" aria-hidden="true"><span></span><span></span><span></span></div>
    <h1>Letterboxd Ratings</h1>
    <p>Average ratings appear on matching HBO Max and Disney+ posters.</p>
  </main>
`;
