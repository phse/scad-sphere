// Soap dish with drain holes and rounded edges.
length = 90;
width = 60;
height = 6;

module tray() {
    minkowski() {
        difference() {
            cube([length, width, height], center = true);
            for (x = [-35 : 7 : 35], y = [-10, 10])
                translate([x, y, 0])
                    cylinder(d = 3, h = height * 2, center = true, $fn = 24);
        }
        sphere(2, $fn = 32);
    }
}

module feet() {
    for (x = [-1, 1], y = [-1, 1])
        translate([x * (length / 2 - 8), y * (width / 2 - 8), -6])
            cylinder(d = 8, h = 4, $fn = 32);
}

tray();
feet();
