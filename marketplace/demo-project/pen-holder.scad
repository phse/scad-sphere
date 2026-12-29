// Pen holder with an engraved label on its sloped front (Text on a face, button with the T in the preview).
/* [Size] */
width = 90; // [60:5:140]
depth = 50;
height = 70;
// Thickness of the walls
wall = 3;

engraved_text_1() color("#2F80ED") holder();

module holder() {
    difference() {
        body(0);
        // Two compartments, open at the top
        difference() {
            body(wall, height + 10);
            translate([(width - wall) / 2, 0, 0]) cube([wall, depth, height + 10]);
        }
    }
}

// Side view: the front leans back, so the label faces up a little.
module body(inset, top = height) {
    translate([inset, 0, 0]) rotate([90, 0, 90]) linear_extrude(width - 2 * inset)
        offset(delta = -inset) polygon([[0, 0], [depth, 0], [depth, top], [22, top], [22, height], [0, 30]]);
}

// Text engraved 0.6 mm deep. The position does not follow changes of the model.
module engraved_text_1() {
    difference() {
        children();
        translate([45, 11, 50]) rotate([61.189, 0, 0]) translate([0, 0, -0.6])
            linear_extrude(height = 0.7) text("PENS", size = 19.5, halign = "center", valign = "center");
    }
}
