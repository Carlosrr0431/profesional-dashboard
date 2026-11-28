-- Baja el egress y los mensajes de Realtime del GPS, sin apagar el mapa.
-- El pin en vivo sigue en driver_locations (como máximo cada 4 s).
-- La fila de drivers solo se reescribe por el pin cada 25 s.
-- Un cambio de disponibilidad, comisión, nombre u otro dato pasa siempre.
-- Ejecutar en el SQL Editor de Supabase (proyecto ProfesionalApp).

CREATE OR REPLACE FUNCTION public.throttle_driver_location_write()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RETURN NEW;
  END IF;

  IF NEW.is_online IS DISTINCT FROM OLD.is_online THEN
    RETURN NEW;
  END IF;

  IF OLD.updated_at IS NOT NULL AND OLD.updated_at > NOW() - INTERVAL '4 seconds' THEN
    RETURN NULL;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_throttle_driver_location_write ON public.driver_locations;
CREATE TRIGGER trg_throttle_driver_location_write
  BEFORE UPDATE ON public.driver_locations
  FOR EACH ROW
  EXECUTE FUNCTION public.throttle_driver_location_write();

CREATE OR REPLACE FUNCTION public.throttle_driver_row_gps()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RETURN NEW;
  END IF;

  IF (to_jsonb(OLD) - 'current_lat' - 'current_lng' - 'updated_at')
     IS DISTINCT FROM
     (to_jsonb(NEW) - 'current_lat' - 'current_lng' - 'updated_at')
  THEN
    RETURN NEW;
  END IF;

  IF OLD.updated_at IS NOT NULL AND OLD.updated_at > NOW() - INTERVAL '25 seconds' THEN
    RETURN NULL;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_throttle_driver_row_gps ON public.drivers;
CREATE TRIGGER trg_throttle_driver_row_gps
  BEFORE UPDATE ON public.drivers
  FOR EACH ROW
  EXECUTE FUNCTION public.throttle_driver_row_gps();
