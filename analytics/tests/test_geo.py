"""Stop positions along a shape, in particular where the shape passes the same place twice."""

import numpy as np
import pytest
import shapely

from analytics.geo import DenseShape, locate_stops_on_shape

STEP = 2.0  # DenseShape samples every 2 m, so distances are only that precise


def shape(*points):
    return DenseShape(shapely.LineString(points))


def test_stops_on_a_straight_line():
    dists, offsets = locate_stops_on_shape(shape((0, 0), (1000, 0)), [0, 400, 1000], [5, 5, 5])
    assert dists == pytest.approx([0, 400, 1000], abs=STEP)
    assert offsets == pytest.approx([5, 5, 5], abs=0.5)


def test_out_and_back_uses_both_passes():
    # Two stops served on the way out and again on the way back, with the terminus between.
    line = shape((0, 0), (1000, 0), (0, 0))
    dists, _ = locate_stops_on_shape(line, [200, 600, 1000, 600, 200], [0] * 5)
    assert dists == pytest.approx([200, 600, 1000, 1400, 1800], abs=STEP)


def test_loop_puts_first_and_last_stop_at_opposite_ends():
    line = shape((0, 0), (500, 0), (500, 500), (0, 500), (0, 0))
    dists, _ = locate_stops_on_shape(line, [0, 500, 0], [0, 250, 0])
    assert dists == pytest.approx([0, 750, 2000], abs=STEP)


def test_stop_far_from_the_shape_keeps_the_order():
    # ZET's feed has a stop at 0,0; it must not break the stops around it.
    dists, offsets = locate_stops_on_shape(shape((0, 0), (1000, 0)), [100, -5000, 800], [0, -5000, 0])
    assert (np.diff(dists) >= 0).all()
    assert dists[0] == pytest.approx(100, abs=STEP)
    assert dists[2] == pytest.approx(800, abs=STEP)
    assert offsets[1] > 5000
