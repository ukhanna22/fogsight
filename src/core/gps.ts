/** GPS speed, read only after the user turns it on. Nothing is stored or sent. */
export interface SpeedFix {
  speed: number | null;
  accuracy: number;
  at: number;
}

function haversine(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export class GpsSpeed {
  private watchId: number | null = null;
  private prev: { lat: number; lon: number; t: number } | null = null;

  static get supported(): boolean {
    return 'geolocation' in navigator;
  }

  start(onFix: (f: SpeedFix) => void, onError: (denied: boolean, message: string) => void): void {
    if (this.watchId !== null || !GpsSpeed.supported) return;
    this.watchId = navigator.geolocation.watchPosition(
      (pos) => {
        const c = pos.coords;
        let speed: number | null = typeof c.speed === 'number' && c.speed >= 0 && isFinite(c.speed) ? c.speed : null;
        const t = pos.timestamp;
        if (speed === null && this.prev && c.accuracy < 30) {
          const dt = (t - this.prev.t) / 1000;
          if (dt >= 1) speed = haversine(this.prev.lat, this.prev.lon, c.latitude, c.longitude) / dt;
        }
        if (c.accuracy < 30) this.prev = { lat: c.latitude, lon: c.longitude, t };
        onFix({ speed, accuracy: c.accuracy, at: performance.now() });
      },
      (err) => onError(err.code === err.PERMISSION_DENIED, err.message),
      { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 },
    );
  }

  stop(): void {
    if (this.watchId !== null) navigator.geolocation.clearWatch(this.watchId);
    this.watchId = null;
    this.prev = null;
  }

  get running(): boolean {
    return this.watchId !== null;
  }
}
