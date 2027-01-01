from setuptools import setup

setup(
    name="home_care_bringup",
    version="1.0.0",
    packages=["home_care_bringup"],
    data_files=[("share/ament_index/resource_index/packages", ["resource/home_care_bringup"]),
                ("share/home_care_bringup", ["package.xml"]),
                ("share/home_care_bringup/launch", ["launch/home_care_full.launch.py"])],
    install_requires=["setuptools"],
)
