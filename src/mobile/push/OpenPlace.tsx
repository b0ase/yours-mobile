import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { onPlaceRoute, takePlaceRoute } from './places';

/** Inside the router: goes to the screen a tapped notification asked for (places.ts). */
const OpenPlace = () => {
  const navigate = useNavigate();
  useEffect(() => {
    const go = () => {
      const to = takePlaceRoute();
      if (to) navigate(to);
    };
    go();
    return onPlaceRoute(go);
  }, [navigate]);
  return null;
};

export default OpenPlace;
