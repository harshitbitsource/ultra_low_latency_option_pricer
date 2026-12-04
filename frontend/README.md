# Ultra Low Latency Option Pricer Frontend

## Setup

The frontend is a static page served by the FastAPI application; it does not
have an npm project or a separate development server. From the repository root:

```bash
python -m pip install -r requirements.txt
python -m uvicorn app:app --reload
```

Open `http://127.0.0.1:8000` in a browser.

## Usage

- Edit the market inputs in the left panel.
- Click `Run analytics` to update model prices, Greeks, volatility, payoff and
  scenario charts.
- Dashboard Black–Scholes prices use the native C++ shared library in-process.
- The Greeks panel renders a rotatable, zoomable 3D spot-by-expiry surface using vectorized NumPy calculations. Set volatility, risk-free rate, dividend yield, strike, expiry, and option type in the pricing inputs.
- Selecting an NSE symbol syncs spot and refreshes provider data every 60 seconds while the page is open. This is periodic polling, not a tick-level feed.
- Plotly.js is loaded from a pinned CDN URL for WebGL surface rendering.
- The native benchmark endpoint remains available through `/api/price`.
- Select a strategy to model its full position, including short call, short put,
  ATM straddle and collar structures.
