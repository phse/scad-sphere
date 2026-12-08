// Name tag for MakerWorld's Parametric Model Maker.
use <lib/shapes.scad>

name = "SCAD";
font = "Comic Sans MS";
plate = "#2F80ED"; // color
letters = "#FFFFFF";

module mw_plate_1() {
    color(plate) base_plate([70, 24, 2]);
    color(letters) translate([35, 12, 2]) linear_extrude(1.2)
        text(name, size = 10, font = font, halign = "center", valign = "center");
    color(letters) translate([8, 12, 2]) linear_extrude(1.2) import("logo.svg", center = true);
}

mw_plate_1();
