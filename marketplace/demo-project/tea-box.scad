// Box with a push-on lid and a label (box from Generate | Print Hardware…).
/* [Label] */
label = "TEA";
label_font = "Liberation Sans:style=Bold";

/* [Box] */
// Corner radius
radius = 6; // [0:20]

color("#2F80ED") box_with_lid(inner = [70, 45, 30], radius = radius, wall = 2, clearance = 0.2);
color("#F2994A") translate([37, 0.01, 18]) rotate([90, 0, 0]) linear_extrude(1)
    text(label, size = 12, font = label_font, halign = "center", valign = "center");

// Box with rounded corners and a push-on lid (SCAD Sphere). inner = usable size [x, y, z] below the lid,
// radius = outer corner radius, clearance = gap between the rim of the lid and the wall (smaller = tighter).
// part = "both" (for printing), "box", "lid" or "closed".
module box_with_lid(inner = [60, 40, 25], radius = 4, wall = 2, clearance = 0.2, part = "both") {
    outer = [inner[0] + 2 * wall, inner[1] + 2 * wall];
    corner = max(0.01, min(radius, outer[0] / 2 - 0.01, outer[1] / 2 - 0.01));
    rim = min(5, inner[2] / 2);
    module outline(inset) translate([inset, inset]) {
        r = max(0.01, corner - inset);
        translate([r, r]) offset(r = r, $fn = 64) square([outer[0] - 2 * inset - 2 * r, outer[1] - 2 * inset - 2 * r]);
    }
    module box() difference() {
        linear_extrude(height = wall + inner[2] + rim) outline(0);
        translate([0, 0, wall]) linear_extrude(height = inner[2] + rim + 1) outline(wall);
    }
    // Lies on its top side, the rim points up
    module lid() {
        linear_extrude(height = wall) outline(0);
        translate([0, 0, wall - 0.01]) linear_extrude(height = rim - clearance + 0.01) difference() {
            outline(wall + clearance);
            outline(2 * wall + clearance);
        }
    }
    if (part == "both" || part == "box" || part == "closed") box();
    if (part == "both") translate([outer[0] + 5, 0, 0]) lid();
    if (part == "lid") lid();
    if (part == "closed") translate([0, outer[1], 2 * wall + inner[2] + rim]) rotate([180, 0, 0]) lid();
}